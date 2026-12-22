/**
 * Reads a data point of another adapter, e.g. the power measured by a smart plug, and checks whether its value
 * can be trusted. Read-only: nothing is ever written to the other adapter.
 *
 * Many sensors report changes only, so an old value alone says nothing. The quality of the state and the
 * connection of its device and adapter are checked first; an age limit applies only if one is configured.
 */

/** Why a data point currently provides no usable value. */
export type DataPointProblem = "not_configured" | "missing" | "unavailable" | "outdated" | "invalid";

/** Result of reading an external data point. */
export type DataPointReading =
	| {
			/** Current value, not yet converted or range checked. */
			value: number;
			/** Unit of the data point, if it has one. */
			unit: string | undefined;
			/** Time of the last change of the value. */
			changedAt: number;
	  }
	| {
			/** Kind of problem. */
			problem: DataPointProblem;
			/** Explanation for the log. */
			reason: string;
	  };

/** Part of the adapter that is needed for reading. */
export type DataPointReader = Pick<ioBroker.Adapter, "namespace" | "getForeignObjectAsync" | "getForeignStateAsync">;

/**
 * Checks an ID from the configuration before it is used for reading or subscribing.
 *
 * @param id - ID of the data point
 * @param namespace - Namespace of this adapter instance, whose own states cannot be a source
 * @returns The problem, undefined if the ID can be used
 */
export function checkDataPointId(
	id: string,
	namespace: string,
): { problem: DataPointProblem; reason: string } | undefined {
	if (!id) {
		return { problem: "not_configured", reason: "no data point selected" };
	}
	// Wildcards would subscribe to more than one state.
	if (/[*?[\]\s]/.test(id)) {
		return { problem: "invalid", reason: "not a valid data point ID" };
	}
	if (id.startsWith(`${namespace}.`)) {
		return { problem: "invalid", reason: "data points of this adapter instance cannot be used" };
	}
	return undefined;
}

/**
 * Finds the source state of an alias.
 *
 * @param object - Object of the data point
 * @returns ID the value is read from, undefined if the object is not an alias
 */
function getAliasTarget(object: ioBroker.StateObject): string | undefined {
	const target = object.common.alias?.id;
	return typeof target === "object" ? target.read : target;
}

/**
 * Checks the connection of the adapter and the device a data point belongs to, as far as they report it.
 *
 * @param adapter - Adapter used for reading
 * @param id - ID of the data point
 * @returns Reason why the value cannot be current, undefined if nothing speaks against it
 */
async function findDisconnection(adapter: DataPointReader, id: string): Promise<string | undefined> {
	const parts = id.split(".");
	const instance = parts.slice(0, 2).join(".");

	// Instances with another mode, e.g. schedule, are not running between two readings.
	const instanceObject = await adapter.getForeignObjectAsync(`system.adapter.${instance}`);
	if (instanceObject && (instanceObject.common as Partial<ioBroker.InstanceCommon>).mode === "daemon") {
		const alive = await adapter.getForeignStateAsync(`system.adapter.${instance}.alive`);
		if (alive?.val !== true) {
			return `instance ${instance} is not running`;
		}
	}

	// Some adapters use a text here, e.g. a list of clients. Only a clear "false" counts.
	const connection = await adapter.getForeignStateAsync(`${instance}.info.connection`);
	if (connection?.val === false) {
		return `instance ${instance} is not connected`;
	}

	// The closest parent object that names a connection state describes the device.
	for (let length = parts.length - 1; length > 2; length--) {
		const parentId = parts.slice(0, length).join(".");
		const parent = await adapter.getForeignObjectAsync(parentId);
		const statusStates = (parent?.common as ioBroker.DeviceCommon | undefined)?.statusStates;
		if (!statusStates?.onlineId && !statusStates?.offlineId) {
			continue;
		}
		const isState = async (stateId: string | undefined, expected: boolean): Promise<boolean> => {
			if (!stateId) {
				return false;
			}
			// The ID may be absolute or relative to the device object.
			const fullId = stateId.startsWith(`${instance}.`) ? stateId : `${parentId}.${stateId}`;
			const state = await adapter.getForeignStateAsync(fullId);
			return state?.val === expected || state?.val === Number(expected);
		};
		if ((await isState(statusStates.onlineId, false)) || (await isState(statusStates.offlineId, true))) {
			return `device ${parentId} is offline`;
		}
		return undefined;
	}
	return undefined;
}

/**
 * Reads a data point and checks whether its value is current.
 *
 * @param adapter - Adapter used for reading
 * @param id - ID of the data point
 * @param maxAgeMs - Longest time since the last update of the value, 0 for no limit
 * @param now - Current time
 * @returns Value or problem
 */
export async function readDataPoint(
	adapter: DataPointReader,
	id: string,
	maxAgeMs: number,
	now: number,
): Promise<DataPointReading> {
	const idProblem = checkDataPointId(id, adapter.namespace);
	if (idProblem) {
		return idProblem;
	}

	const object = await adapter.getForeignObjectAsync(id);
	if (object?.type !== "state") {
		return { problem: "missing", reason: "the data point does not exist" };
	}

	const target = getAliasTarget(object);
	if (target) {
		if (target.startsWith(`${adapter.namespace}.`)) {
			return { problem: "invalid", reason: "data points of this adapter instance cannot be used" };
		}
		if (!(await adapter.getForeignObjectAsync(target))) {
			return { problem: "missing", reason: `the alias target ${target} does not exist` };
		}
	}

	const disconnection = await findDisconnection(adapter, target ?? id);
	if (disconnection) {
		return { problem: "unavailable", reason: disconnection };
	}

	const state = await adapter.getForeignStateAsync(id);
	if (state?.val === undefined || state.val === null) {
		return { problem: "unavailable", reason: "the data point has no value" };
	}
	// Any quality other than 0 marks an error or a substitute value, i.e. not a measurement.
	if (state.q) {
		return { problem: "unavailable", reason: `the value is marked with quality 0x${state.q.toString(16)}` };
	}

	const value = typeof state.val === "string" && state.val.trim() ? Number(state.val) : state.val;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return { problem: "invalid", reason: "the value is not a number" };
	}
	if (maxAgeMs > 0 && now - state.ts > maxAgeMs) {
		return { problem: "outdated", reason: `no update for more than ${Math.round(maxAgeMs / 60_000)} minute(s)` };
	}

	return { value, unit: object.common.unit, changedAt: state.lc };
}
