/**
 * Effective power and energy of one Mill device.
 *
 * The power comes either from the Mill device itself or from an external data point. If the selected source fails,
 * the power becomes empty and the status says why. The adapter never switches to the other source on its own and
 * never writes a 0 that was not reported.
 */

import { Mutex } from "async-mutex";
import {
	advanceMeter,
	checkPower,
	convertEnergy,
	convertPower,
	PowerIntegrator,
	roundEnergy,
	type ConsumptionConfig,
	type MeterBaseline,
} from "./consumption";
import { checkDataPointId, readDataPoint, type DataPointProblem } from "./externalDataPoint";
import { sanitizeLogMessage } from "./utils";

/** Values of the status states. */
export type ConsumptionStatus = "ok" | "waiting" | "inactive" | DataPointProblem;

/** Origin of the energy value. */
export type EnergySource = "mill_calculated" | "external_calculated" | "external_counter";

/** Power reported by a Mill device with one poll of /control-status. */
export interface MillPowerReport {
	/** Reported power in watts, undefined if the response contains none. */
	power: number | undefined;
	/** Set if there was no usable response at all. */
	failed?: boolean;
	/** Set if the adapter stops polling after this value. */
	suspended?: boolean;
}

/** State IDs relative to the device root. */
export const CONSUMPTION_STATES = {
	power: "consumption.power",
	powerSource: "consumption.power_source",
	powerStatus: "consumption.power_status",
	energy: "consumption.energy",
	energySource: "consumption.energy_source",
	energyStatus: "consumption.energy_status",
	counterReading: "consumption.external_counter_reading",
} as const;

/** An external source is checked at least this often, because it may fail without any state change. */
export const EXTERNAL_CHECK_INTERVAL_MS = 30_000;

/** ioBroker state quality "general problem by device". */
export const QUALITY_BAD = 0x41;

/** Settings of a {@link ConsumptionMeter}. */
export interface ConsumptionMeterOptions {
	/** Device name for the log. */
	name: string;
	/** Power and energy settings of the device. */
	config: ConsumptionConfig;
	/** Longest time between two polls of the Mill device that still counts as uninterrupted. */
	maxPollGapMs: number;
	/** Longest time without an update of an external value, 0 for no limit. */
	maxAgeMs: number;
	/** Current time, replaceable for tests. */
	now?: () => number;
}

/** Calculates and publishes the effective power and the energy of one device. */
export class ConsumptionMeter {
	private readonly mutex = new Mutex();
	private readonly config: ConsumptionConfig;
	private readonly external: boolean;
	private readonly integrator: PowerIntegrator;
	private readonly now: () => number;

	private deviceId: string | undefined;
	private energy = 0;
	private baseline: MeterBaseline | undefined;
	private powerStatus: ConsumptionStatus = "waiting";
	private energyStatus: ConsumptionStatus = "waiting";
	private checkTimer: ioBroker.Timeout | undefined;
	private checkPending = false;
	private isStopping = false;
	private updateFailed = false;

	/**
	 * @param adapter - Adapter instance
	 * @param options - Settings of the device
	 */
	public constructor(
		private readonly adapter: ioBroker.Adapter,
		private readonly options: ConsumptionMeterOptions,
	) {
		this.config = options.config;
		this.external = options.config.powerSource === "external";
		this.integrator = new PowerIntegrator(this.external ? 3 * EXTERNAL_CHECK_INTERVAL_MS : options.maxPollGapMs);
		this.now = options.now ?? Date.now;
	}

	private get usesCounter(): boolean {
		return this.external && this.config.energyStateId !== "";
	}

	/**
	 * Starts the calculation for an identified device and continues its stored energy.
	 * Rejects if the stored energy cannot be read, because it must not start again at 0 then.
	 *
	 * @param deviceId - MAC-based device ID whose objects exist
	 */
	public async start(deviceId: string): Promise<void> {
		await this.stop();
		await this.mutex.runExclusive(async () => {
			const stored = await this.adapter.getStateAsync(`${deviceId}.${CONSUMPTION_STATES.energy}`);
			this.energy = typeof stored?.val === "number" && stored.val > 0 ? stored.val : 0;
			await this.loadBaseline(deviceId);

			this.deviceId = deviceId;
			this.isStopping = false;
			this.integrator.interrupt();
			this.powerStatus = "waiting";
			this.energyStatus = "waiting";

			const energySource: EnergySource = this.usesCounter
				? "external_counter"
				: this.external
					? "external_calculated"
					: "mill_calculated";
			await this.write(CONSUMPTION_STATES.powerSource, this.config.powerSource);
			await this.write(CONSUMPTION_STATES.energySource, energySource);
			await this.writePower(undefined);
			await this.write(CONSUMPTION_STATES.powerStatus, this.powerStatus);
			await this.write(CONSUMPTION_STATES.energyStatus, this.energyStatus);
			await this.write(CONSUMPTION_STATES.energy, roundEnergy(this.energy));
			await this.write(CONSUMPTION_STATES.counterReading, this.baseline?.value ?? null);
		});

		if (this.external) {
			for (const id of new Set([this.config.powerStateId, this.config.energyStateId])) {
				if (!checkDataPointId(id, this.adapter.namespace)) {
					await this.adapter.subscribeForeignStatesAsync(id);
				}
			}
			this.checkExternal();
		}
	}

	/** Stops the calculation. The energy is kept, the power is no longer known. */
	public async stop(): Promise<void> {
		this.isStopping = true;
		this.clearCheckTimer();
		await this.mutex.runExclusive(async () => {
			this.clearCheckTimer();
			if (!this.deviceId) {
				return;
			}
			try {
				await this.writePower(undefined);
				await this.write(CONSUMPTION_STATES.powerStatus, "inactive");
				await this.write(CONSUMPTION_STATES.energyStatus, "inactive");
			} finally {
				this.deviceId = undefined;
			}
		});
	}

	/**
	 * Checks whether a changed state belongs to this meter.
	 *
	 * @param id - Full state ID
	 * @returns Whether {@link checkExternal} should be called
	 */
	public usesState(id: string): boolean {
		return this.external && (id === this.config.powerStateId || id === this.config.energyStateId);
	}

	/**
	 * Processes the power reported by the Mill device. Ignored if an external source is selected.
	 *
	 * @param report - Result of one poll
	 */
	public onMillPower(report: MillPowerReport): void {
		if (this.external) {
			return;
		}
		const now = this.now();
		this.enqueue(async () => {
			const power = report.failed ? undefined : checkPower(report.power);
			if (power === undefined) {
				this.integrator.interrupt();
			} else {
				this.energy += this.integrator.addPolledValue(power, now);
				await this.write(CONSUMPTION_STATES.energy, roundEnergy(this.energy));
			}

			let status: ConsumptionStatus = "ok";
			if (report.suspended) {
				this.integrator.interrupt();
				status = "inactive";
			} else if (power === undefined) {
				status = report.failed ? "unavailable" : "invalid";
			}
			await this.writePower(status === "ok" ? power : undefined);
			// The device itself already logs a lost connection.
			await this.setPowerStatus(status);
			await this.setEnergyStatus(status);
		});
	}

	/** Reads the external data points now and schedules the next check. */
	public checkExternal(): void {
		// Changes that arrive before a waiting check has started are covered by that check.
		if (!this.external || this.checkPending) {
			return;
		}
		this.checkPending = true;
		this.enqueue(
			async () => {
				this.checkPending = false;
				this.clearCheckTimer();
				try {
					await this.updateExternalPower();
					if (this.usesCounter) {
						await this.updateExternalCounter();
					}
				} finally {
					this.scheduleCheck();
				}
			},
			() => {
				this.checkPending = false;
			},
		);
	}

	private async updateExternalPower(): Promise<void> {
		const id = this.config.powerStateId;
		const reading = await readDataPoint(this.adapter, id, this.options.maxAgeMs, this.now());
		let status: ConsumptionStatus = "ok";
		let reason = "";
		let power: number | undefined;

		if ("problem" in reading) {
			status = reading.problem;
			reason = reading.reason;
		} else {
			const watts = convertPower(reading.value, reading.unit);
			power = checkPower(watts);
			if (power === undefined) {
				status = "invalid";
				reason =
					watts === undefined
						? `the unit "${reading.unit}" is not a power`
						: `${reading.value} ${reading.unit ?? "W"} is not a plausible power`;
			}
		}

		if (power === undefined || "problem" in reading) {
			this.integrator.interrupt();
		} else {
			const added = this.integrator.addHeldValue(power, reading.changedAt, this.now());
			if (!this.usesCounter) {
				this.energy += added;
				await this.write(CONSUMPTION_STATES.energy, roundEnergy(this.energy));
			}
		}

		await this.writePower(power);
		if (await this.setPowerStatus(status)) {
			this.logSourceChange("power", id, status, reason);
		}
		if (!this.usesCounter) {
			await this.setEnergyStatus(status);
		}
	}

	private async updateExternalCounter(): Promise<void> {
		const id = this.config.energyStateId;
		const reading = await readDataPoint(this.adapter, id, this.options.maxAgeMs, this.now());
		let status: ConsumptionStatus = "ok";
		let reason = "";

		if ("problem" in reading) {
			status = reading.problem;
			reason = reading.reason;
		} else {
			const value = convertEnergy(reading.value, reading.unit, this.config.energyUnit);
			if (value === undefined) {
				status = "invalid";
				reason = reading.unit
					? `the unit "${reading.unit}" is not an energy`
					: "the data point has no unit, select one in the configuration";
			} else if (value < 0) {
				status = "invalid";
				reason = "the counter reading is negative";
			} else {
				await this.addCounterReading(value);
			}
		}

		if (await this.setEnergyStatus(status)) {
			this.logSourceChange("energy", id, status, reason);
		}
	}

	private async addCounterReading(value: number): Promise<void> {
		const step = advanceMeter(this.baseline, value, this.now());
		if (step.event) {
			this.adapter.log.info(
				`Energy counter ${this.config.energyStateId} of ${this.options.name} ${
					step.event === "reset" ? "was reset" : "made an implausible jump"
				} (${this.baseline?.value} -> ${value} kWh). Counting continues from the new reading.`,
			);
		}
		this.baseline = step.baseline;
		// The reading is stored first: an interruption between the two writes must not count energy twice.
		await this.write(CONSUMPTION_STATES.counterReading, step.baseline.value);
		this.energy += step.added;
		await this.write(CONSUMPTION_STATES.energy, roundEnergy(this.energy));
	}

	/**
	 * Restores the last reading of the external counter, so energy counted while the adapter was stopped is
	 * included. A reading of another data point is discarded.
	 *
	 * @param deviceId - MAC-based device ID
	 */
	private async loadBaseline(deviceId: string): Promise<void> {
		this.baseline = undefined;
		const stateId = `${deviceId}.${CONSUMPTION_STATES.counterReading}`;
		const counterId = this.usesCounter ? this.config.energyStateId : "";
		const object = await this.adapter.getObjectAsync(stateId);
		if (object?.native.counterId === counterId) {
			const stored = await this.adapter.getStateAsync(stateId);
			if (counterId && typeof stored?.val === "number") {
				this.baseline = { value: stored.val, ts: stored.lc };
			}
			return;
		}
		// Remove the old reading before the new counter is recorded; the opposite order could mix them up.
		await this.adapter.setState(stateId, null, true);
		await this.adapter.extendObject(stateId, { native: { counterId } });
	}

	private logSourceChange(kind: "power" | "energy", id: string, status: ConsumptionStatus, reason: string): void {
		if (status === "ok") {
			this.adapter.log.info(`External ${kind} data point ${id} of ${this.options.name} provides valid values.`);
			return;
		}
		this.adapter.log.warn(
			`External ${kind} data point${id ? ` ${sanitizeLogMessage(id)}` : ""} of ${this.options.name} cannot be used: ${sanitizeLogMessage(reason)}. The Mill value is not used as a substitute.`,
		);
	}

	private async setPowerStatus(status: ConsumptionStatus): Promise<boolean> {
		const changed = status !== this.powerStatus;
		this.powerStatus = status;
		await this.write(CONSUMPTION_STATES.powerStatus, status);
		return changed;
	}

	private async setEnergyStatus(status: ConsumptionStatus): Promise<boolean> {
		const changed = status !== this.energyStatus;
		this.energyStatus = status;
		await this.write(CONSUMPTION_STATES.energyStatus, status);
		return changed;
	}

	private async writePower(power: number | undefined): Promise<void> {
		await this.write(CONSUMPTION_STATES.power, power ?? null, power === undefined ? QUALITY_BAD : 0);
	}

	private async write(id: string, value: ioBroker.StateValue, quality: 0 | typeof QUALITY_BAD = 0): Promise<void> {
		if (this.deviceId) {
			await this.adapter.setStateChangedAsync(`${this.deviceId}.${id}`, { val: value, ack: true, q: quality });
		}
	}

	/**
	 * Runs updates one after the other. A failing database is logged once until an update succeeds again.
	 *
	 * @param update - Update to run while the meter is started
	 * @param skipped - Called instead if the meter has been stopped
	 */
	private enqueue(update: () => Promise<void>, skipped?: () => void): void {
		void this.mutex
			.runExclusive(async () => {
				if (!this.deviceId) {
					skipped?.();
					return;
				}
				await update();
				this.updateFailed = false;
			})
			.catch(error => {
				this.integrator.interrupt();
				if (!this.updateFailed) {
					this.updateFailed = true;
					this.adapter.log.warn(
						`Could not update the consumption of ${this.options.name}: ${sanitizeLogMessage(error instanceof Error ? error.message : String(error))}`,
					);
				}
			});
	}

	private scheduleCheck(): void {
		if (this.isStopping) {
			return;
		}
		this.checkTimer = this.adapter.setTimeout(() => {
			this.checkTimer = undefined;
			this.checkExternal();
		}, EXTERNAL_CHECK_INTERVAL_MS);
	}

	private clearCheckTimer(): void {
		if (this.checkTimer !== undefined) {
			this.adapter.clearTimeout(this.checkTimer);
			this.checkTimer = undefined;
		}
	}
}
