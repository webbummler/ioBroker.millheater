/**
 * Effective power and total energy of one Mill device.
 *
 * Power and energy sources are independent. The selected source is never substituted automatically.
 * Invalid or unavailable measurements keep the last numeric value and mark its quality as bad.
 */

import { Mutex } from "async-mutex";
import {
	advanceMeter,
	checkPower,
	convertEnergy,
	convertPower,
	parseConsumptionConfig,
	PowerIntegrator,
	roundEnergy,
	type ConsumptionConfig,
	type MeterBaseline,
} from "./consumption";
import { checkDataPointId, readDataPoint, type DataPointProblem } from "./externalDataPoint";
import { isValidNumber, sanitizeLogMessage } from "./utils";
import type { MillPowerReport } from "./millPowerReport";

/** Values of the status states. */
export type ConsumptionStatus = "ok" | "waiting" | "inactive" | DataPointProblem;

/** State IDs relative to the device root. */
export const CONSUMPTION_STATES = {
	powerSource: "consumption.power_source",
	powerSourceId: "consumption.power_source_id",
	power: "consumption.power",
	powerStatus: "consumption.power_status",
	energySource: "consumption.energy_source",
	energySourceId: "consumption.energy_source_id",
	powerMaxAge: "consumption.power_max_age",
	energy: "consumption.energy",
	energyBaseline: "consumption.energy_baseline",
	energyStatus: "consumption.energy_status",
	resetEnergyCounter: "consumption.reset_energy_counter",
} as const;

// energyBaseline is deliberately excluded: it is an internal output, not a configuration input.
const OWN_STATE_SUFFIXES = [
	CONSUMPTION_STATES.powerSource,
	CONSUMPTION_STATES.powerSourceId,
	CONSUMPTION_STATES.energySource,
	CONSUMPTION_STATES.energySourceId,
	CONSUMPTION_STATES.powerMaxAge,
	CONSUMPTION_STATES.resetEnergyCounter,
] as const;

/** ioBroker state quality "general problem by device". */
export const QUALITY_BAD = 0x41;

/** Maximum configurable age for an external power value, in minutes (24 hours). */
const MAX_POWER_MAX_AGE_MINUTES = 24 * 60;

/** Settings of a {@link ConsumptionMeter}. */
export interface ConsumptionMeterOptions {
	/** Device name for the log. */
	name: string;
	/** Default settings used when the configuration states have not been created yet. */
	config?: ConsumptionConfig;
	/** Longest gap between Mill polls that still counts as continuous power. */
	maxPollGapMs: number;
	/** Current time, replaceable for tests. */
	now?: () => number;
}

/** Last accepted external power value and the timestamps used for integration and age checks. */
interface ExternalPowerReading {
	/** Power in watts. */
	value: number;
	/** Time of the last value change. */
	changedAt: number;
	/** Time of the last state write, including writes with an unchanged value. */
	updatedAt: number | undefined;
}

/** External energy-counter baseline persisted in the dedicated JSON state. */
interface StoredMeterBaseline extends MeterBaseline {
	/** Full state ID of the external counter this baseline belongs to. */
	counterId: string;
}

/** Calculates and publishes the effective power and total energy of one device. */
export class ConsumptionMeter {
	private readonly mutex = new Mutex();
	private config: ConsumptionConfig;
	private integrator: PowerIntegrator;
	private readonly now: () => number;

	private deviceId: string | undefined;
	private energy = 0;
	private baseline: MeterBaseline | undefined;
	private powerStatus: ConsumptionStatus = "waiting";
	private energyStatus: ConsumptionStatus = "waiting";
	private powerMaxAgeMinutes = 0;
	private updateFailed = false;
	private stopping = false;
	private integrationTimer: ioBroker.Timeout | undefined;
	private externalPower: ExternalPowerReading | undefined;
	private readonly subscribedStates = new Set<string>();
	private readonly ownStateIds = new Set<string>();

	/**
	 * @param adapter - Adapter instance.
	 * @param options - Settings of the device.
	 */
	public constructor(
		private readonly adapter: ioBroker.Adapter,
		private readonly options: ConsumptionMeterOptions,
	) {
		this.config = options.config ?? parseConsumptionConfig({});
		this.integrator = this.createIntegrator();
		this.now = options.now ?? Date.now;
	}

	/** @returns Whether an external power data point is selected. */
	private get usesExternalPower(): boolean {
		return this.config.powerSource === "external";
	}

	/** @returns Whether an external cumulative energy counter is selected. */
	private get usesExternalCounter(): boolean {
		return this.config.energySource === "external";
	}

	/**
	 * Starts the meter for an identified device and continues its stored energy.
	 * A failed start is isolated by the adapter and must not stop the Mill device itself.
	 *
	 * @param deviceId - MAC-based device ID whose objects exist.
	 */
	public async start(deviceId: string): Promise<void> {
		await this.stop();
		await this.mutex.runExclusive(async () => {
			this.deviceId = deviceId;
			this.ownStateIds.clear();
			for (const state of OWN_STATE_SUFFIXES) {
				this.ownStateIds.add(`${this.adapter.namespace}.${this.stateId(state)}`);
			}
			this.stopping = false;
			this.updateFailed = false;

			const stored = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.energy));
			this.energy =
				typeof stored?.val === "number" && Number.isFinite(stored.val) && stored.val >= 0 ? stored.val : 0;
			await this.readConfiguration();
			this.integrator = this.createIntegrator();
			this.integrator.interrupt();
			this.externalPower = undefined;
			await this.loadBaseline();

			this.powerStatus = this.config.powerSource === "none" ? "inactive" : "waiting";
			this.energyStatus =
				this.config.energySource === "none" ||
				(this.config.energySource === "power" && this.config.powerSource === "none")
					? "inactive"
					: "waiting";

			await this.write(CONSUMPTION_STATES.powerSource, this.config.powerSource);
			await this.write(CONSUMPTION_STATES.powerSourceId, this.config.powerStateId);
			await this.write(CONSUMPTION_STATES.energySource, this.config.energySource);
			await this.write(CONSUMPTION_STATES.energySourceId, this.config.energyStateId);
			await this.write(CONSUMPTION_STATES.powerMaxAge, this.powerMaxAgeMinutes);
			await this.write(CONSUMPTION_STATES.resetEnergyCounter, false);
			await this.writePowerUnavailable();
			await this.write(CONSUMPTION_STATES.powerStatus, this.powerStatus);
			await this.writeEnergy(this.energy, QUALITY_BAD);
			await this.write(CONSUMPTION_STATES.energyStatus, this.energyStatus);
		});

		await this.subscribeSelectedSources();
		await this.refreshSelectedSources();
		this.scheduleIntegration();
	}

	/** Stops the meter but preserves the last numeric power and total energy values. */
	public async stop(): Promise<void> {
		this.stopping = true;
		this.clearIntegrationTimer();
		await this.mutex.runExclusive(async () => {
			if (!this.deviceId) {
				return;
			}
			try {
				if (this.externalPower && this.config.energySource === "power") {
					this.addExternalPowerToEnergy(this.now());
				}
				await this.writePowerUnavailable();
				await this.writeEnergy(this.energy, QUALITY_BAD);
				await this.write(CONSUMPTION_STATES.powerStatus, "inactive");
				await this.write(CONSUMPTION_STATES.energyStatus, "inactive");
			} finally {
				this.powerStatus = "inactive";
				this.energyStatus = "inactive";
				this.externalPower = undefined;
				this.deviceId = undefined;
				this.ownStateIds.clear();
			}
		});
	}

	/**
	 * Checks whether a changed state belongs to this meter.
	 *
	 * @param id - Full state ID.
	 * @returns Whether the state should be handled by this meter.
	 */
	public usesState(id: string): boolean {
		if (!this.deviceId) {
			return false;
		}
		return (
			this.ownStateIds.has(id) ||
			(this.usesExternalPower && id === this.config.powerStateId) ||
			(this.usesExternalCounter && id === this.config.energyStateId)
		);
	}

	/**
	 * Processes a state change from the device configuration or a selected external source.
	 *
	 * @param id - Full state ID.
	 * @param state - New state, or undefined when the source state was deleted.
	 */
	public async handleStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
		await this.enqueue(async () => {
			if (!this.deviceId) {
				return;
			}
			const ownPrefix = `${this.adapter.namespace}.${this.stateId("consumption.")}`;
			const relativeId = id.startsWith(ownPrefix) ? id.slice(ownPrefix.length) : "";

			if (relativeId === "reset_energy_counter") {
				if (state?.ack === false && state.val === true) {
					await this.resetEnergyCounterLocked();
					await this.write(CONSUMPTION_STATES.resetEnergyCounter, false);
				}
				return;
			}

			if (state && state.ack === false) {
				switch (relativeId) {
					case "power_source":
						await this.changeConfiguration("powerSource", state.val);
						return;
					case "power_source_id":
						await this.changeConfiguration("powerStateId", state.val);
						return;
					case "energy_source":
						await this.changeConfiguration("energySource", state.val);
						return;
					case "energy_source_id":
						await this.changeConfiguration("energyStateId", state.val);
						return;
					case "power_max_age":
						await this.changePowerMaxAge(state.val);
						return;
				}
			}

			if (this.usesExternalPower && id === this.config.powerStateId) {
				await this.updateExternalPower();
			}
			if (this.usesExternalCounter && id === this.config.energyStateId) {
				await this.updateExternalCounter();
			}
		});
	}

	/**
	 * Processes the power reported by the Mill device. Ignored unless Mill is the selected source.
	 *
	 * @param report - Result of one poll.
	 */
	public onMillPower(report: MillPowerReport): void {
		if (this.config.powerSource !== "mill") {
			return;
		}
		void this.enqueue(async () => {
			if (this.config.powerSource !== "mill") {
				return;
			}
			const now = this.now();
			if (report.failed) {
				this.integrator.interrupt();
				await this.writePowerUnavailable();
				await this.setPowerStatus("unavailable");
				if (this.config.energySource === "power") {
					await this.writeEnergy(this.energy, QUALITY_BAD);
					await this.setEnergyStatus("unavailable");
				}
				return;
			}

			const power = checkPower(report.power);
			if (power === undefined) {
				this.integrator.interrupt();
				await this.writePowerUnavailable();
				await this.setPowerStatus("invalid");
				if (this.config.energySource === "power") {
					await this.writeEnergy(this.energy, QUALITY_BAD);
					await this.setEnergyStatus("invalid");
				}
				return;
			}

			await this.write(CONSUMPTION_STATES.power, power);
			await this.setPowerStatus("ok");
			if (this.config.energySource === "power") {
				this.energy += this.integrator.addPolledValue(power, now);
				await this.writeEnergy(this.energy, 0);
				await this.setEnergyStatus("ok");
			}
		});
	}

	/** Reads the currently selected external source or sources once, e.g. after startup. */
	public async refreshSelectedSources(): Promise<void> {
		await this.enqueue(async () => {
			if (this.usesExternalPower) {
				await this.updateExternalPower();
			} else if (this.config.powerSource === "none") {
				await this.writePowerUnavailable();
				await this.setPowerStatus("inactive");
			}
			if (this.usesExternalCounter) {
				await this.updateExternalCounter();
			} else if (
				this.config.energySource === "none" ||
				(this.config.energySource === "power" && this.config.powerSource === "none")
			) {
				await this.writeEnergy(this.energy, 0);
				await this.setEnergyStatus("inactive");
			}
		});
	}

	/**
	 * Resets the internal cumulative energy counter. An external energy counter is only read to establish
	 * a new baseline; it is never modified.
	 */
	public async resetEnergyCounter(): Promise<void> {
		await this.enqueue(async () => this.resetEnergyCounterLocked());
	}

	/** Resets the total while the meter mutex is held. */
	private async resetEnergyCounterLocked(): Promise<void> {
		this.energy = 0;
		this.integrator.interrupt();
		if (this.usesExternalPower && this.config.energySource === "power" && this.externalPower) {
			const now = this.now();
			this.externalPower = { ...this.externalPower, changedAt: now };
			this.integrator.addHeldValue(this.externalPower.value, now, now);
		} else if (this.config.powerSource === "mill" && this.config.energySource === "power") {
			const currentPower = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.power));
			if (currentPower?.ack === true && currentPower.q === 0 && typeof currentPower.val === "number") {
				const power = checkPower(currentPower.val);
				if (power !== undefined) {
					this.integrator.addPolledValue(power, this.now());
				}
			}
		}
		if (this.usesExternalCounter) {
			const reading = await readDataPoint(this.adapter, this.config.energyStateId);
			if ("problem" in reading) {
				this.baseline = undefined;
				await this.persistBaseline();
				await this.writeEnergy(this.energy, QUALITY_BAD);
				await this.setEnergyStatus(reading.problem);
				this.logSourceChange("energy", this.config.energyStateId, reading.problem, reading.reason);
				return;
			}
			const value = convertEnergy(reading.value, reading.unit);
			if (value === undefined || value < 0 || !Number.isFinite(value)) {
				this.baseline = undefined;
				await this.persistBaseline();
				await this.writeEnergy(this.energy, QUALITY_BAD);
				await this.setEnergyStatus("invalid");
				this.logSourceChange(
					"energy",
					this.config.energyStateId,
					"invalid",
					"the counter value or unit is invalid",
				);
				return;
			}
			this.baseline = { value, ts: this.now() };
			await this.persistBaseline();
			await this.writeEnergy(this.energy, 0);
			await this.setEnergyStatus("ok");
			return;
		}

		this.baseline = undefined;
		await this.persistBaseline();
		await this.writeEnergy(this.energy, 0);
		if (this.config.energySource === "none" || this.config.powerSource === "none") {
			await this.setEnergyStatus("inactive");
		} else {
			await this.setEnergyStatus("waiting");
		}
	}

	/**
	 * Validates and applies the maximum age of an external power value.
	 *
	 * @param value - Unacknowledged value written by the user or a script.
	 */
	private async changePowerMaxAge(value: ioBroker.StateValue): Promise<void> {
		if (!isValidNumber(value, { integer: true, min: 0, max: MAX_POWER_MAX_AGE_MINUTES })) {
			this.adapter.log.warn(
				`Invalid maximum age of external power for ${this.options.name}; ` +
					`expected an integer from 0 to ${MAX_POWER_MAX_AGE_MINUTES} minutes.`,
			);
			await this.write(CONSUMPTION_STATES.powerMaxAge, this.powerMaxAgeMinutes);
			return;
		}
		this.powerMaxAgeMinutes = value;
		await this.write(CONSUMPTION_STATES.powerMaxAge, value);
		if (this.usesExternalPower) {
			// Re-read even after expiry, when the last accepted reading has already been discarded.
			await this.updateExternalPower();
		}
	}

	/**
	 * Validates and applies one writable source setting from the consumption channel.
	 *
	 * @param key - Setting being changed.
	 * @param value - Unacknowledged value written by the user or a script.
	 */
	private async changeConfiguration(
		key: "powerSource" | "powerStateId" | "energySource" | "energyStateId",
		value: ioBroker.StateValue,
	): Promise<void> {
		const previous = this.config;
		let next: ConsumptionConfig = { ...previous };
		let accepted: string;

		switch (key) {
			case "powerSource":
				if (value !== "mill" && value !== "external" && value !== "none") {
					this.adapter.log.warn(
						`Invalid power source for ${this.options.name}: ${sanitizeLogMessage(String(value))}.`,
					);
					await this.write(CONSUMPTION_STATES.powerSource, previous.powerSource);
					return;
				}
				next = { ...next, powerSource: value };
				accepted = value;
				break;
			case "powerStateId":
			case "energyStateId":
				if (typeof value !== "string") {
					this.adapter.log.warn(`Invalid external data point ID for ${this.options.name}.`);
					await this.write(
						key === "powerStateId" ? CONSUMPTION_STATES.powerSourceId : CONSUMPTION_STATES.energySourceId,
						key === "powerStateId" ? previous.powerStateId : previous.energyStateId,
					);
					return;
				}
				accepted = value.trim();
				next =
					key === "powerStateId" ? { ...next, powerStateId: accepted } : { ...next, energyStateId: accepted };
				break;
			case "energySource":
				if (value !== "power" && value !== "external" && value !== "none") {
					this.adapter.log.warn(
						`Invalid energy source for ${this.options.name}: ${sanitizeLogMessage(String(value))}.`,
					);
					await this.write(CONSUMPTION_STATES.energySource, previous.energySource);
					return;
				}
				next = { ...next, energySource: value };
				accepted = value;
				break;
		}

		const powerChanged =
			previous.powerSource !== next.powerSource ||
			(next.powerSource === "external" && previous.powerStateId !== next.powerStateId);
		const energyChanged =
			previous.energySource !== next.energySource ||
			(next.energySource === "external" && previous.energyStateId !== next.energyStateId);
		if (!powerChanged && !energyChanged) {
			this.config = next;
			const unchangedSourceId =
				key === "powerSource"
					? CONSUMPTION_STATES.powerSource
					: key === "powerStateId"
						? CONSUMPTION_STATES.powerSourceId
						: key === "energySource"
							? CONSUMPTION_STATES.energySource
							: CONSUMPTION_STATES.energySourceId;
			await this.write(unchangedSourceId, accepted);
			return;
		}

		// Finish the previous external-power interval before changing its source or energy mode.
		if (previous.powerSource === "external" && previous.energySource === "power" && this.externalPower) {
			this.addExternalPowerToEnergy(this.now());
			await this.writeEnergy(this.energy, 0);
		}

		this.config = next;
		const stateId =
			key === "powerSource"
				? CONSUMPTION_STATES.powerSource
				: key === "powerStateId"
					? CONSUMPTION_STATES.powerSourceId
					: key === "energySource"
						? CONSUMPTION_STATES.energySource
						: CONSUMPTION_STATES.energySourceId;
		await this.write(stateId, accepted);
		await this.subscribeSelectedSources();

		if (powerChanged) {
			this.clearIntegrationTimer();
			this.integrator = this.createIntegrator();
			this.integrator.interrupt();
			this.externalPower = undefined;
			if (this.usesExternalPower) {
				await this.updateExternalPower();
			} else {
				if (this.config.powerSource === "none") {
					await this.writePowerUnavailable();
					await this.setPowerStatus("inactive");
				} else {
					await this.writePowerUnavailable();
					await this.setPowerStatus("waiting");
				}
				if (this.config.energySource === "power") {
					await this.writeEnergy(this.energy, this.config.powerSource === "none" ? 0 : QUALITY_BAD);
					await this.setEnergyStatus(this.config.powerSource === "none" ? "inactive" : "waiting");
				}
			}
		}

		if (energyChanged) {
			this.clearIntegrationTimer();
			this.integrator = this.createIntegrator();
			this.integrator.interrupt();
			this.baseline = undefined;
			await this.persistBaseline();
			if (this.usesExternalCounter) {
				await this.updateExternalCounter();
			} else if (this.config.energySource === "power") {
				if (this.usesExternalPower) {
					await this.updateExternalPower();
				} else {
					await this.writeEnergy(this.energy, 0);
					await this.setEnergyStatus(this.config.powerSource === "none" ? "inactive" : "waiting");
				}
			} else {
				await this.writeEnergy(this.energy, 0);
				await this.setEnergyStatus("inactive");
			}
		}
	}

	/** Reads, validates and publishes the selected external power source. */
	private async updateExternalPower(): Promise<void> {
		const id = this.config.powerStateId;
		const reading = await readDataPoint(this.adapter, id);
		const now = this.now();
		const previousPower = this.externalPower;
		const previousExpiry = this.externalPowerExpiresAt(previousPower);
		if (previousPower && previousExpiry !== undefined && now >= previousExpiry) {
			const updatedAt = "problem" in reading ? undefined : reading.updatedAt;
			const wasRefreshed =
				updatedAt !== undefined && previousPower.updatedAt !== undefined && updatedAt > previousPower.updatedAt;
			if (!wasRefreshed) {
				this.addExternalPowerToEnergy(previousExpiry);
				this.integrator.interrupt();
				this.externalPower = undefined;
				this.clearIntegrationTimer();
				if (!("problem" in reading)) {
					await this.markExternalPowerUnavailable(
						`the last update is older than ${this.powerMaxAgeMinutes} minutes`,
					);
					return;
				}
			} else if (updatedAt >= previousExpiry) {
				// The source recovered after the previous value expired. Do not count the gap.
				this.addExternalPowerToEnergy(previousExpiry);
				this.integrator.interrupt();
				this.externalPower = undefined;
				this.clearIntegrationTimer();
			}
		}
		if ("problem" in reading) {
			this.addExternalPowerToEnergy(this.now());
			this.integrator.interrupt();
			this.externalPower = undefined;
			this.clearIntegrationTimer();
			await this.writePowerUnavailable();
			if (await this.setPowerStatus(reading.problem)) {
				this.logSourceChange("power", id, reading.problem, reading.reason);
			}
			if (this.config.energySource === "power") {
				await this.writeEnergy(this.energy, QUALITY_BAD);
				await this.setEnergyStatus(reading.problem);
			}
			return;
		}

		const watts = convertPower(reading.value, reading.unit);
		const power = checkPower(watts);
		if (power === undefined) {
			this.addExternalPowerToEnergy(this.now());
			this.integrator.interrupt();
			this.externalPower = undefined;
			this.clearIntegrationTimer();
			const reason =
				watts === undefined
					? `the unit "${reading.unit ?? ""}" is missing or is not a power unit`
					: `${reading.value} ${reading.unit ?? ""} is not a plausible power`;
			await this.writePowerUnavailable();
			if (await this.setPowerStatus("invalid")) {
				this.logSourceChange("power", id, "invalid", reason);
			}
			if (this.config.energySource === "power") {
				await this.writeEnergy(this.energy, QUALITY_BAD);
				await this.setEnergyStatus("invalid");
			}
			return;
		}

		const ageProblem = this.externalPowerAgeProblem(power, reading.updatedAt, now);
		if (ageProblem) {
			await this.markExternalPowerUnavailable(ageProblem);
			return;
		}
		const added = this.integrator.addHeldValue(power, reading.changedAt, now);
		await this.write(CONSUMPTION_STATES.power, power);
		if (await this.setPowerStatus("ok")) {
			this.logSourceChange("power", id, "ok", "");
		}
		this.externalPower = { value: power, changedAt: reading.changedAt, updatedAt: reading.updatedAt ?? now };
		if (this.config.energySource === "power") {
			this.energy += added;
			await this.writeEnergy(this.energy, 0);
			await this.setEnergyStatus("ok");
		}
		this.scheduleIntegration();
	}

	/** Reads the selected cumulative energy counter and adds only its new delta. */
	private async updateExternalCounter(): Promise<void> {
		const id = this.config.energyStateId;
		const reading = await readDataPoint(this.adapter, id);
		if ("problem" in reading) {
			await this.writeEnergy(this.energy, QUALITY_BAD);
			if (await this.setEnergyStatus(reading.problem)) {
				this.logSourceChange("energy", id, reading.problem, reading.reason);
			}
			return;
		}

		const value = convertEnergy(reading.value, reading.unit);
		if (value === undefined || value < 0 || !Number.isFinite(value)) {
			const reason = reading.unit
				? `the unit "${reading.unit}" is not an energy unit or the reading is negative`
				: "the data point has no energy unit";
			await this.writeEnergy(this.energy, QUALITY_BAD);
			if (await this.setEnergyStatus("invalid")) {
				this.logSourceChange("energy", id, "invalid", reason);
			}
			return;
		}

		const previousBaseline = this.baseline;
		const step = advanceMeter(previousBaseline, value, this.now());
		if (step.event) {
			const event = step.event === "reset" ? "was reset" : "made an implausible jump";
			this.adapter.log.info(
				`Energy counter ${id} of ${this.options.name} ${event} ` +
					`(${previousBaseline?.value} -> ${value} kWh). Counting continues from the new reading.`,
			);
		}
		const baselineChanged =
			previousBaseline?.value !== step.baseline.value ||
			previousBaseline.ts !== step.baseline.ts ||
			previousBaseline.beforeReset !== step.baseline.beforeReset;
		this.baseline = step.baseline;
		// Store a changed baseline first. An interruption between writes can lose one increment, but never count it twice.
		if (baselineChanged) {
			await this.persistBaseline();
		}
		this.energy += step.added;
		await this.writeEnergy(this.energy, 0);
		if (await this.setEnergyStatus("ok")) {
			this.logSourceChange("energy", id, "ok", "");
		}
	}

	/** Loads the writable source selectors and data point IDs from the device object tree. */
	private async readConfiguration(): Promise<void> {
		const source = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.powerSource));
		const sourceId = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.powerSourceId));
		const energySource = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.energySource));
		const energySourceId = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.energySourceId));
		const powerMaxAge = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.powerMaxAge));
		if (powerMaxAge?.val === undefined || powerMaxAge.val === null) {
			this.powerMaxAgeMinutes = 0;
		} else if (isValidNumber(powerMaxAge.val, { integer: true, min: 0, max: MAX_POWER_MAX_AGE_MINUTES })) {
			this.powerMaxAgeMinutes = powerMaxAge.val;
		} else {
			this.powerMaxAgeMinutes = 0;
			this.adapter.log.warn(
				`Ignoring invalid maximum age of external power for ${this.options.name}; ` +
					`expected an integer from 0 to ${MAX_POWER_MAX_AGE_MINUTES} minutes.`,
			);
		}
		this.config = parseConsumptionConfig({
			powerSource: source?.val ?? this.config.powerSource,
			powerStateId: sourceId?.val ?? this.config.powerStateId,
			energySource: energySource?.val ?? this.config.energySource,
			energyStateId: energySourceId?.val ?? this.config.energyStateId,
		});
	}

	/** Restores the selected external counter baseline from its dedicated JSON state. */
	private async loadBaseline(): Promise<void> {
		const stored = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.energyBaseline));
		let persisted: unknown;
		if (typeof stored?.val === "string") {
			try {
				persisted = JSON.parse(stored.val) as unknown;
			} catch {
				persisted = undefined;
			}
		}

		this.baseline = undefined;
		if (
			this.usesExternalCounter &&
			this.config.energyStateId !== "" &&
			persisted !== null &&
			typeof persisted === "object" &&
			!Array.isArray(persisted)
		) {
			const candidate = persisted as Record<string, unknown>;
			if (
				candidate.counterId === this.config.energyStateId &&
				typeof candidate.value === "number" &&
				Number.isFinite(candidate.value) &&
				candidate.value >= 0 &&
				typeof candidate.ts === "number" &&
				Number.isFinite(candidate.ts) &&
				candidate.ts >= 0
			) {
				const beforeReset = candidate.beforeReset;
				this.baseline = {
					value: candidate.value,
					ts: candidate.ts,
					...(typeof beforeReset === "number" && Number.isFinite(beforeReset) && beforeReset >= 0
						? { beforeReset }
						: {}),
				};
			}
		}

		if (this.baseline === undefined && stored?.val !== "null") {
			await this.persistBaseline();
		}
	}

	/** Persists the external counter baseline as JSON without changing the cumulative energy value. */
	private async persistBaseline(): Promise<void> {
		if (!this.deviceId) {
			return;
		}
		const baseline: StoredMeterBaseline | null =
			this.usesExternalCounter && this.baseline
				? { counterId: this.config.energyStateId, ...this.baseline }
				: null;
		// The baseline changes only when persistBaseline is called, so no previous-state read is needed.
		await this.adapter.setState(this.stateId(CONSUMPTION_STATES.energyBaseline), {
			val: JSON.stringify(baseline),
			ack: true,
			q: 0,
		});
	}

	/**
	 * Subscribes to the selected external sources.
	 *
	 * Subscriptions remain active until adapter shutdown because the same foreign state ID may be
	 * used by multiple heaters. A meter must not unsubscribe a source that another meter still uses.
	 */
	private async subscribeSelectedSources(): Promise<void> {
		if (this.usesExternalPower) {
			await this.subscribeSource(this.config.powerStateId);
		}
		if (this.usesExternalCounter) {
			await this.subscribeSource(this.config.energyStateId);
		}
	}

	/**
	 * Subscribes to one selected foreign state only once per meter.
	 *
	 * @param id - Full foreign state ID.
	 */
	private async subscribeSource(id: string): Promise<void> {
		if (this.subscribedStates.has(id) || checkDataPointId(id, this.adapter.namespace)) {
			return;
		}
		try {
			await this.adapter.subscribeForeignStatesAsync(id);
			this.subscribedStates.add(id);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.adapter.log.warn(
				`Could not subscribe to external data point ${sanitizeLogMessage(id)}: ${sanitizeLogMessage(reason)}`,
			);
		}
	}
	/**
	 * Adds energy from the last accepted external power value without re-reading the foreign state.
	 * Integration is capped at the configured age limit, even if a timer or state event is delayed.
	 *
	 * @param now - Current time.
	 */
	private addExternalPowerToEnergy(now: number): void {
		if (!this.externalPower || this.config.energySource !== "power") {
			return;
		}
		const expiresAt = this.externalPowerExpiresAt(this.externalPower);
		const integrationEnd = expiresAt === undefined ? now : Math.min(now, expiresAt);
		this.energy += this.integrator.addHeldValue(
			this.externalPower.value,
			this.externalPower.changedAt,
			integrationEnd,
		);
	}

	/**
	 * Returns the expiry time for a positive external power value, if age monitoring applies.
	 *
	 * @param power - External power reading to evaluate; defaults to the current reading.
	 */
	private externalPowerExpiresAt(power: ExternalPowerReading | undefined = this.externalPower): number | undefined {
		if (
			!power ||
			power.value <= 0 ||
			power.updatedAt === undefined ||
			this.powerMaxAgeMinutes <= 0 ||
			this.config.powerSource !== "external" ||
			this.config.energySource !== "power"
		) {
			return undefined;
		}
		return power.updatedAt + this.powerMaxAgeMinutes * 60_000;
	}

	/**
	 * Returns whether the last positive external power value has reached its age limit.
	 *
	 * @param now - Current time in milliseconds.
	 */
	private isExternalPowerStale(now: number): boolean {
		const expiresAt = this.externalPowerExpiresAt();
		return expiresAt !== undefined && now >= expiresAt;
	}

	/**
	 * Explains why a newly read external power value exceeds the configured age limit.
	 *
	 * @param power - External power value in watts.
	 * @param updatedAt - Last update timestamp in milliseconds, if available.
	 * @param now - Current time in milliseconds.
	 */
	private externalPowerAgeProblem(power: number, updatedAt: number | undefined, now: number): string | undefined {
		if (
			power <= 0 ||
			this.powerMaxAgeMinutes <= 0 ||
			this.config.powerSource !== "external" ||
			this.config.energySource !== "power"
		) {
			return undefined;
		}
		if (updatedAt === undefined) {
			return "the data point has no valid update timestamp";
		}
		if (now >= updatedAt + this.powerMaxAgeMinutes * 60_000) {
			return `the last update is older than ${this.powerMaxAgeMinutes} minutes`;
		}
		return undefined;
	}

	/**
	 * Marks power and energy unavailable and stops integrating the old external value.
	 *
	 * @param reason - Explanation for marking the external source unavailable.
	 */
	private async markExternalPowerUnavailable(reason: string): Promise<void> {
		this.addExternalPowerToEnergy(this.now());
		this.integrator.interrupt();
		this.externalPower = undefined;
		this.clearIntegrationTimer();
		await this.writePowerUnavailable();
		if (await this.setPowerStatus("unavailable")) {
			this.logSourceChange("power", this.config.powerStateId, "unavailable", reason);
		}
		if (this.config.energySource === "power") {
			await this.writeEnergy(this.energy, QUALITY_BAD);
			await this.setEnergyStatus("unavailable");
		}
	}

	/** Schedules energy integration and the next external-value age check. */
	private scheduleIntegration(): void {
		this.clearIntegrationTimer();
		if (
			this.stopping ||
			!this.deviceId ||
			!this.externalPower ||
			this.config.powerSource !== "external" ||
			this.config.energySource !== "power"
		) {
			return;
		}
		const expiresAt = this.externalPowerExpiresAt();
		const delay = expiresAt === undefined ? 30_000 : Math.max(0, Math.min(30_000, expiresAt - this.now()));
		this.integrationTimer = this.adapter.setTimeout(() => {
			this.integrationTimer = undefined;
			void this.enqueue(async () => {
				const now = this.now();
				if (this.isExternalPowerStale(now)) {
					// Re-read ts at the deadline so an unchanged-but-refreshed value stays valid.
					await this.updateExternalPower();
					return;
				}
				this.addExternalPowerToEnergy(now);
				await this.writeEnergy(this.energy, 0);
				await this.setEnergyStatus("ok");
				this.scheduleIntegration();
			});
		}, delay);
	}

	/** Cancels the timer used to integrate an unchanged external power value. */
	private clearIntegrationTimer(): void {
		if (this.integrationTimer !== undefined) {
			this.adapter.clearTimeout(this.integrationTimer);
			this.integrationTimer = undefined;
		}
	}

	/**
	 * Writes the power status state.
	 *
	 * @param status - New status.
	 * @returns Whether the status changed.
	 */
	private async setPowerStatus(status: ConsumptionStatus): Promise<boolean> {
		const changed = status !== this.powerStatus;
		this.powerStatus = status;
		await this.write(CONSUMPTION_STATES.powerStatus, status);
		return changed;
	}

	/**
	 * Writes the energy status state.
	 *
	 * @param status - New status.
	 * @returns Whether the status changed.
	 */
	private async setEnergyStatus(status: ConsumptionStatus): Promise<boolean> {
		const changed = status !== this.energyStatus;
		this.energyStatus = status;
		await this.write(CONSUMPTION_STATES.energyStatus, status);
		return changed;
	}

	/** Marks power unavailable while retaining the last finite numeric value. */
	private async writePowerUnavailable(): Promise<void> {
		if (!this.deviceId) {
			return;
		}
		const current = await this.adapter.getStateAsync(this.stateId(CONSUMPTION_STATES.power));
		const lastValue = typeof current?.val === "number" && Number.isFinite(current.val) ? current.val : null;
		await this.write(CONSUMPTION_STATES.power, lastValue, QUALITY_BAD);
	}

	/**
	 * Writes the cumulative total rounded to the adapter's storage precision.
	 *
	 * @param value - Total energy in kWh.
	 * @param quality - ioBroker quality value to persist.
	 */
	private async writeEnergy(value: number, quality: 0 | typeof QUALITY_BAD): Promise<void> {
		await this.write(CONSUMPTION_STATES.energy, roundEnergy(value), quality);
	}

	/**
	 * Writes an acknowledged state only when its value or quality needs to change.
	 *
	 * @param id - State ID relative to the device.
	 * @param value - Acknowledged value to store.
	 * @param quality - ioBroker quality value to persist.
	 */
	private async write(id: string, value: ioBroker.StateValue, quality: 0 | typeof QUALITY_BAD = 0): Promise<void> {
		if (!this.deviceId) {
			return;
		}
		const stateId = this.stateId(id);
		const current = await this.adapter.getStateAsync(stateId);
		if (current?.val === value && current.ack === true && (current.q ?? 0) === quality) {
			return;
		}
		// The previous-state check avoids redundant writes; setState lets us await and handle database errors.
		await this.adapter.setState(stateId, { val: value, ack: true, q: quality });
	}

	/**
	 * Builds a state ID relative to this adapter instance.
	 *
	 * @param id - State ID relative to the device root.
	 * @returns Full adapter state ID.
	 */
	private stateId(id: string): string {
		return `${this.deviceId ? `${this.deviceId}.` : ""}${id}`;
	}

	/** Creates an integrator with the gap limit appropriate for the selected power source. */
	private createIntegrator(): PowerIntegrator {
		return new PowerIntegrator(
			this.config.powerSource === "external" ? Number.MAX_SAFE_INTEGER : this.options.maxPollGapMs,
		);
	}

	/**
	 * Logs a selected external source only when its usable status changes.
	 *
	 * @param kind - Power or energy source.
	 * @param id - Selected external state ID.
	 * @param status - Current source status.
	 * @param reason - Explanation for an unavailable or invalid value.
	 */
	private logSourceChange(kind: "power" | "energy", id: string, status: ConsumptionStatus, reason: string): void {
		if (status === "ok") {
			this.adapter.log.info(`External ${kind} data point ${id} of ${this.options.name} provides valid values.`);
			return;
		}
		const source = `External ${kind} data point${id ? ` ${sanitizeLogMessage(id)}` : ""} of ${this.options.name}`;
		this.adapter.log.warn(`${source} cannot be used: ${sanitizeLogMessage(reason)}.`);
	}

	/**
	 * Runs updates one after another. A failing state database is logged once until an update succeeds again.
	 *
	 * @param update - Update to run while the meter is started.
	 */
	private enqueue(update: () => Promise<void>): Promise<void> {
		return this.mutex
			.runExclusive(async () => {
				if (!this.deviceId || this.stopping) {
					return;
				}
				await update();
				this.updateFailed = false;
			})
			.catch(error => {
				this.integrator.interrupt();
				if (!this.updateFailed) {
					this.updateFailed = true;
					const reason = error instanceof Error ? error.message : String(error);
					this.adapter.log.warn(
						`Could not update the consumption of ${this.options.name}: ${sanitizeLogMessage(reason)}`,
					);
				}
			});
	}
}
