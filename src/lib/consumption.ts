/**
 * Power and energy calculations for one Mill device. Pure functions and values only, without ioBroker access.
 *
 * Power is handled in watts, energy in kWh and time in milliseconds.
 */

import { isValidNumber } from "./utils";

/** Where the effective power of a device comes from. */
export type PowerSource = "mill" | "external";

/** Units an external energy counter can have. */
const ENERGY_UNITS = ["Wh", "kWh", "MWh"] as const;

/** Unit of an external energy counter; "auto" reads it from the object of the data point. */
export type EnergyUnit = "auto" | (typeof ENERGY_UNITS)[number];

/** Power and energy settings of one configured device. */
export interface ConsumptionConfig {
	/** Source of the effective power. */
	powerSource: PowerSource;
	/** Data point with the measured power, only used for the external source. */
	powerStateId: string;
	/** Optional data point with an energy counter, only used for the external source. */
	energyStateId: string;
	/** Unit of the energy counter. */
	energyUnit: EnergyUnit;
}

/** Last accepted reading of an external energy counter. */
export interface MeterBaseline {
	/** Reading in kWh. */
	value: number;
	/** Time of the last change of the reading. */
	ts: number;
	/** Reading before a reset, until the counter runs again. */
	beforeReset?: number;
}

/** Result of one reading of an external energy counter. */
export interface MeterStep {
	/** Energy to add in kWh, never negative. */
	added: number;
	/** Reading the next step is compared with. */
	baseline: MeterBaseline;
	/** Set if the reading does not continue the previous one. */
	event: "reset" | "jump" | undefined;
}

/** No Mill heater and no household socket gets near this power; higher values are measurement errors. */
export const MAX_PLAUSIBLE_POWER_W = 10_000;

/** Power meters report small negative values around zero; anything below is a wrong sign or a feed-in. */
const ZERO_NOISE_W = 1;

/** A counter may step back by this much through rounding without having been reset. */
const METER_NOISE_KWH = 0.01;

/** Full step of a counter without decimals, which may follow shortly after the previous reading. */
const METER_STEP_KWH = 1;

const MS_PER_HOUR = 3_600_000;

/**
 * Reads the power and energy settings of one row of the device table.
 *
 * @param entry - Configured device entry; entries saved by older versions have none of the settings
 * @returns Complete settings
 */
export function parseConsumptionConfig(entry: Record<string, unknown>): ConsumptionConfig {
	const id = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
	return {
		powerSource: entry.externalPower === true ? "external" : "mill",
		powerStateId: id(entry.powerStateId),
		energyStateId: id(entry.energyStateId),
		energyUnit: ENERGY_UNITS.find(unit => unit === entry.energyUnit) ?? "auto",
	};
}

/**
 * Converts a power value to watts.
 *
 * @param value - Value of the data point
 * @param unit - common.unit of the data point; watts are assumed if there is none
 * @returns Power in watts, undefined for a unit that is not a power
 */
export function convertPower(value: number, unit: string | undefined): number | undefined {
	switch (unit?.trim().toLowerCase() ?? "") {
		case "":
		case "w":
			return value;
		case "kw":
			return value * 1000;
		default:
			return undefined;
	}
}

/**
 * Converts the reading of an energy counter to kWh.
 *
 * @param value - Value of the data point
 * @param unit - common.unit of the data point
 * @param selected - Unit from the configuration, which wins over common.unit
 * @returns Energy in kWh, undefined if the unit is missing or not an energy
 */
export function convertEnergy(value: number, unit: string | undefined, selected: EnergyUnit): number | undefined {
	switch ((selected === "auto" ? (unit ?? "") : selected).trim().toLowerCase()) {
		case "wh":
			return value / 1000;
		case "kwh":
			return value;
		case "mwh":
			return value * 1000;
		default:
			return undefined;
	}
}

/**
 * Checks a power value.
 *
 * @param value - Power in watts
 * @returns The power, undefined if it is not a plausible consumption
 */
export function checkPower(value: unknown): number | undefined {
	if (!isValidNumber(value, { min: -ZERO_NOISE_W, max: MAX_PLAUSIBLE_POWER_W })) {
		return undefined;
	}
	return value > 0 ? value : 0;
}

/**
 * Rounds an energy to the resolution of the state (0.1 Wh).
 *
 * @param value - Energy in kWh
 * @returns Rounded energy in kWh
 */
export function roundEnergy(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

/** Adds up power over time. Never bridges gaps: energy that was not observed is not counted. */
export class PowerIntegrator {
	private last: { power: number; ts: number } | undefined;

	/**
	 * @param maxGapMs - Longest time between two values that still counts as uninterrupted
	 */
	public constructor(private readonly maxGapMs: number) {}

	/** Forgets the last value, so the time until the next value is not counted. */
	public interrupt(): void {
		this.last = undefined;
	}

	/**
	 * Adds a value that was polled; the power in between is taken as the mean of both values.
	 *
	 * @param power - Power in watts
	 * @param now - Time of the value
	 * @returns Added energy in kWh
	 */
	public addPolledValue(power: number, now: number): number {
		const previous = this.advance(power, now);
		return previous ? (((previous.power + power) / 2) * (now - previous.ts)) / MS_PER_HOUR / 1000 : 0;
	}

	/**
	 * Adds a value that is reported on change; the previous power lasted until the time of the change.
	 *
	 * @param power - Power in watts
	 * @param changedAt - Time of the last change of the value
	 * @param now - Current time
	 * @returns Added energy in kWh
	 */
	public addHeldValue(power: number, changedAt: number, now: number): number {
		const previous = this.advance(power, now);
		if (!previous) {
			return 0;
		}
		const change = Math.min(Math.max(changedAt, previous.ts), now);
		return (previous.power * (change - previous.ts) + power * (now - change)) / MS_PER_HOUR / 1000;
	}

	private advance(power: number, now: number): { power: number; ts: number } | undefined {
		const previous = this.last;
		this.last = { power, ts: now };
		return previous && now >= previous.ts && now - previous.ts <= this.maxGapMs ? previous : undefined;
	}
}

/**
 * Compares the reading of an energy counter with the previous one.
 *
 * A counter that was reset or replaced only sets a new starting point: how much it had counted before the
 * first reading is unknown.
 *
 * @param previous - Last accepted reading, undefined for a counter that has not been read yet
 * @param value - Current reading in kWh
 * @param now - Current time
 * @returns Energy to add and the reading to compare with next time
 */
export function advanceMeter(previous: MeterBaseline | undefined, value: number, now: number): MeterStep {
	const baseline = { value, ts: now };
	if (!previous) {
		return { added: 0, baseline, event: undefined };
	}

	const added = value - previous.value;
	if (added < -METER_NOISE_KWH) {
		return { added: 0, baseline: { ...baseline, beforeReset: previous.value }, event: "reset" };
	}
	if (added <= 0) {
		return { added: 0, baseline: previous, event: undefined };
	}

	// Some meters report 0 for a moment after a power failure and then continue with the old reading.
	if (previous.beforeReset !== undefined && value >= previous.beforeReset) {
		return advanceMeter({ value: previous.beforeReset, ts: previous.ts }, value, now);
	}

	const hours = Math.max(0, now - previous.ts) / MS_PER_HOUR;
	if (added > hours * (MAX_PLAUSIBLE_POWER_W / 1000) + METER_STEP_KWH) {
		return { added: 0, baseline, event: "jump" };
	}
	return { added, baseline, event: undefined };
}
