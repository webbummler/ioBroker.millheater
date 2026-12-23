/**
 * Reads one configured ioBroker data point and validates the value itself.
 *
 * External points are deliberately treated as plain sources: no adapter or device connection state is
 * inspected. A value is usable only when it is a confirmed, good-quality numeric state with a compatible unit.
 */

/** Why a data point currently provides no usable value. */
export type DataPointProblem = "not_configured" | "missing" | "unavailable" | "invalid";

/** Result of reading an external data point. */
export type DataPointReading =
	| {
			/** Current numeric value, before unit conversion. */
			value: number;
			/** Unit from common.unit. */
			unit: string | undefined;
			/** Time of the last value change; used to integrate changes accurately. */
			changedAt: number;
			/** Time the state was last written, including writes with an unchanged value. */
			updatedAt: number | undefined;
	  }
	| {
			/** Kind of problem. */
			problem: DataPointProblem;
			/** Explanation for the log. */
			reason: string;
	  };

/** Part of the adapter required to read a foreign data point. */
export type DataPointReader = Pick<ioBroker.Adapter, "namespace" | "getForeignObjectAsync" | "getForeignStateAsync">;

/**
 * Validates an external state ID before reading or subscribing to it.
 *
 * @param id - Full state ID.
 * @param namespace - Namespace of this adapter instance.
 * @returns The problem, or undefined if the ID is syntactically usable.
 */
export function checkDataPointId(
	id: string,
	namespace: string,
): { problem: DataPointProblem; reason: string } | undefined {
	if (!id) {
		return { problem: "not_configured", reason: "no data point selected" };
	}
	if (id.includes("*") || id.includes("?") || id.includes("[") || id.includes("]") || /\s/.test(id)) {
		return { problem: "invalid", reason: "not a valid data point ID" };
	}
	if (id.startsWith(`${namespace}.`)) {
		return { problem: "invalid", reason: "data points of this adapter instance cannot be used" };
	}
	return undefined;
}

/**
 * Reads and validates a numeric external data point.
 *
 * @param adapter - Adapter used for reading.
 * @param id - Full state ID.
 * @returns Value and unit, or a reason why the source cannot be used.
 */
export async function readDataPoint(adapter: DataPointReader, id: string): Promise<DataPointReading> {
	try {
		const idProblem = checkDataPointId(id, adapter.namespace);
		if (idProblem) {
			return idProblem;
		}

		const object = await adapter.getForeignObjectAsync(id);
		if (!object || object.type !== "state") {
			return { problem: "missing", reason: "the data point does not exist" };
		}
		if (object.common.type !== "number") {
			return { problem: "invalid", reason: "the data point is not a numeric state" };
		}

		const state = await adapter.getForeignStateAsync(id);
		if (!state) {
			return { problem: "unavailable", reason: "the data point has no value" };
		}
		const stateValue: unknown = state.val;
		if (state.ack !== true) {
			return { problem: "unavailable", reason: "the value is not acknowledged (ack is not true)" };
		}
		if (state.q !== 0) {
			return {
				problem: "unavailable",
				reason: `the value is marked with quality 0x${Number(state.q ?? 0).toString(16)}`,
			};
		}
		if (typeof stateValue !== "number" || !Number.isFinite(stateValue)) {
			return { problem: "invalid", reason: "the value is not a finite number" };
		}

		const updatedAt =
			typeof state.ts === "number" && Number.isFinite(state.ts) ? state.ts : undefined;
		const changedAt =
			typeof state.lc === "number" && Number.isFinite(state.lc) ? state.lc : updatedAt;
		if (changedAt === undefined) {
			return { problem: "unavailable", reason: "the data point has no valid timestamp" };
		}

		return {
			value: stateValue,
			unit: object.common.unit,
			changedAt,
			updatedAt,
		};
	} catch (error) {
		return {
			problem: "unavailable",
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}
