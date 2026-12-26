import * as assert from "node:assert/strict";
import { createRequire } from "node:module";
import type * as Http from "node:http";
import * as net from "node:net";
import {
	classifyTimezoneOffset,
	MillHeaterDevice,
	readHeatingLevelPercentage,
	TIMEZONE_OFFSET_NOT_SET,
	TimezoneOffsetSupport,
	type HeaterStatus,
	type MillHeaterDeviceCallbacks,
} from "./millHeaterDevice";

const http = createRequire(__filename)("node:http") as typeof Http;

/** Private members used by the tests. */
interface DeviceInternals {
	deviceId: string | undefined;
	loadThermostatMode: () => Promise<void>;
	rememberThermostatMode: (mode: string) => void;
}

/** Private members used by the initialization retry tests. */
interface InitializationInternals {
	getStatus: () => Promise<HeaterStatus | undefined>;
	loadThermostatMode: () => Promise<void>;
	updateFastData: () => Promise<void>;
	updateSlowData: () => Promise<void>;
	startPolling: () => void;
	tryInitialize: () => Promise<void>;
	acceptMacAddress: (macAddress: string) => Promise<boolean>;
	isInitialized: boolean;
	apiRequestsPaused: boolean;
	discoveryRetryTimer: NodeJS.Timeout | undefined;
	setStateChanged: (id: string, value: ioBroker.StateValue) => void;
	deviceId: string | undefined;
	isObjectsCreated: boolean;
}

/** Private members used by the state-write queue overflow test. */
interface StateWriteInternals {
	apiMutex: { isLocked: () => boolean };
	pendingStateChanges: number;
	timezoneOffsetSupport: TimezoneOffsetSupport;
	storedThermostatMode: string | undefined;
	deviceId: string | undefined;
	callApi: (path: string, skipIfBusy?: boolean) => Promise<Record<string, unknown> | undefined>;
}

/** Private members used by the time-zone tests. */
interface TimezoneInternals {
	deviceId: string | undefined;
	isObjectsCreated: boolean;
	timezoneOffsetSupport: TimezoneOffsetSupport;
	updateFirmwareVersion: (version: string | undefined) => void;
	getTimezoneOffset: () => Promise<void>;
	setTimezoneOffset: (value: number) => Promise<void>;
}

/**
 * Creates a device with a minimal adapter that keeps one object in memory.
 *
 * @param native - Native part of the stored device object
 * @returns Device, its private members and the recorded object writes
 */
function createDevice(native: Record<string, unknown>): {
	device: MillHeaterDevice;
	internals: DeviceInternals;
	writes: Array<Record<string, unknown>>;
} {
	const writes: Array<Record<string, unknown>> = [];
	const adapter = {
		log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
		getObjectAsync: async () => Promise.resolve({ _id: "aabbccddeeff", type: "device", common: {}, native }),
		extendObject: async (_id: string, obj: { native: Record<string, unknown> }) => {
			writes.push(obj.native);
			Object.assign(native, obj.native);
			return Promise.resolve({ id: _id });
		},
	} as unknown as ioBroker.Adapter;
	const callbacks = {} as MillHeaterDeviceCallbacks;
	const device = new MillHeaterDevice(adapter, { host: "192.168.1.2", pollWhenOff: true }, callbacks, 5, 10, 60);
	const internals = device as unknown as DeviceInternals;
	internals.deviceId = "aabbccddeeff";
	return { device, internals, writes };
}

describe("MillHeaterDevice last thermostat mode", () => {
	it("restores the stored thermostat mode after a restart", async () => {
		const { device, internals } = createDevice({ lastThermostatMode: "Weekly program" });
		assert.equal(device.lastThermostatMode, undefined);
		await internals.loadThermostatMode();
		assert.equal(device.lastThermostatMode, "Weekly program");
	});

	it("ignores invalid stored values", async () => {
		for (const value of ["Off", "Something else", 3, null]) {
			const { device, internals } = createDevice({ lastThermostatMode: value });
			await internals.loadThermostatMode();
			assert.equal(device.lastThermostatMode, undefined);
		}
	});

	it("writes the mode only when it changes and never stores Off", async () => {
		const { device, internals, writes } = createDevice({ lastThermostatMode: "Weekly program" });
		await internals.loadThermostatMode();

		internals.rememberThermostatMode("Weekly program");
		internals.rememberThermostatMode("Off");
		internals.rememberThermostatMode("Unknown");
		assert.deepEqual(writes, []);
		assert.equal(device.lastThermostatMode, "Weekly program");

		internals.rememberThermostatMode("Independent device");
		internals.rememberThermostatMode("Independent device");
		await Promise.resolve();
		assert.deepEqual(writes, [{ lastThermostatMode: "Independent device" }]);
		assert.equal(device.lastThermostatMode, "Independent device");
	});
});

interface ReachabilityInternals {
	deviceId: string | undefined;
	updateApiConnectionState: (connected: boolean, path?: string, error?: Error) => void;
}

describe("MillHeaterDevice reachability state", () => {
	it("writes the legacy reachable state only after the official unreachable state", () => {
		const states: Array<[string, ioBroker.StateValue]> = [];
		const adapter = {
			log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
			setStateChanged: (id: string, value: ioBroker.StateValue) => states.push([id, value]),
		} as unknown as ioBroker.Adapter;
		const callbacks = { onConnectionChanged: () => undefined } as unknown as MillHeaterDeviceCallbacks;
		const device = new MillHeaterDevice(adapter, { host: "192.168.1.2", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as ReachabilityInternals;
		internals.deviceId = "aabbccddeeff";

		internals.updateApiConnectionState(false);
		assert.deepEqual(states, [
			["aabbccddeeff.info.unreachable", true],
			["aabbccddeeff.info.connection", false],
		]);

		states.length = 0;
		internals.updateApiConnectionState(true);
		assert.deepEqual(states, [
			["aabbccddeeff.info.unreachable", false],
			["aabbccddeeff.info.connection", true],
		]);
	});
});

describe("MillHeaterDevice timezone offset", () => {
	it("classifies the answers of GET /timezone-offset", () => {
		assert.equal(
			classifyTimezoneOffset({ status: "ok", timezone_offset: 60 }, {}),
			TimezoneOffsetSupport.Supported,
		);
		assert.equal(
			classifyTimezoneOffset({ status: "ok", timezone_offset: TIMEZONE_OFFSET_NOT_SET }, {}),
			TimezoneOffsetSupport.Supported,
		);
		assert.equal(classifyTimezoneOffset({ status: "ok", timezone_offset: 900 }, {}), TimezoneOffsetSupport.Unknown);
		assert.equal(classifyTimezoneOffset(undefined, { httpStatus: 404 }), TimezoneOffsetSupport.Missing);
		assert.equal(
			classifyTimezoneOffset(undefined, { httpStatus: 503, apiStatus: "Failed to create response body" }),
			TimezoneOffsetSupport.Broken,
		);
		assert.equal(
			classifyTimezoneOffset(undefined, { apiStatus: "Failed to create response body" }),
			TimezoneOffsetSupport.Broken,
		);
		assert.equal(classifyTimezoneOffset(undefined, { httpStatus: 500 }), TimezoneOffsetSupport.Broken);
		assert.equal(classifyTimezoneOffset(undefined, { networkError: "timeout" }), TimezoneOffsetSupport.Unknown);
		assert.equal(classifyTimezoneOffset(undefined, {}), TimezoneOffsetSupport.Unknown);
	});

	/** Answer of the test server for /timezone-offset. */
	interface Answer {
		code: number;
		body: string;
	}

	/**
	 * Starts a local HTTP server that plays a Mill device and a device that talks to it.
	 *
	 * @param answer - Answer for GET /timezone-offset, can be changed during the test
	 * @returns Device internals, recorded requests, logs and state writes, and a function to stop the server
	 */
	async function startDevice(answer: Answer): Promise<{
		internals: TimezoneInternals;
		requests: string[];
		logs: Record<"debug" | "info" | "warn" | "error", string[]>;
		states: Array<[string, ioBroker.StateValue]>;
		close: () => Promise<void>;
	}> {
		const requests: string[] = [];
		const server = http.createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			if (req.method === "POST") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end('{"status":"ok"}');
				return;
			}
			res.writeHead(answer.code, { "Content-Type": "application/json" });
			res.end(answer.body);
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as net.AddressInfo).port;
		const globalAgent = http.globalAgent;
		const originalCreateConnection = globalAgent.createConnection;
		const sockets: net.Socket[] = [];
		globalAgent.createConnection = (_options: Http.ClientRequestArgs): net.Socket => {
			const socket = net.connect({ host: "127.0.0.1", port });
			sockets.push(socket);
			return socket;
		};

		const logs = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
		const states: Array<[string, ioBroker.StateValue]> = [];
		const adapter = {
			log: {
				debug: (m: string) => logs.debug.push(m),
				info: (m: string) => logs.info.push(m),
				warn: (m: string) => logs.warn.push(m),
				error: (m: string) => logs.error.push(m),
			},
			setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms),
			clearTimeout: (t: NodeJS.Timeout) => clearTimeout(t),
			setStateChanged: async (id: string, val: ioBroker.StateValue) => {
				states.push([id, val]);
				return Promise.resolve({ id, notChanged: false });
			},
		} as unknown as ioBroker.Adapter;
		const callbacks = { onConnectionChanged: () => undefined } as unknown as MillHeaterDeviceCallbacks;
		const device = new MillHeaterDevice(
			adapter,
			{ host: "millheater-unit-test.test", pollWhenOff: true },
			callbacks,
			5,
			10,
			60,
		);
		const internals = device as unknown as TimezoneInternals;
		internals.deviceId = "aabbccddeeff";
		internals.isObjectsCreated = true;
		internals.updateFirmwareVersion("0x260422");
		return {
			internals,
			requests,
			logs,
			states,
			close: async () => {
				globalAgent.createConnection = originalCreateConnection;
				for (const socket of sockets) {
					socket.destroy();
				}
				await new Promise<void>(resolve => server.close(() => resolve()));
			},
		};
	}

	it("stops polling a broken endpoint, keeps the device online and checks again after a firmware change", async () => {
		const answer = { code: 503, body: '{"status":"Failed to create response body"}' };
		const { internals, requests, logs, states, close } = await startDevice(answer);
		try {
			await internals.getTimezoneOffset();
			await internals.getTimezoneOffset();
			assert.deepEqual(requests, ["GET /timezone-offset"]);
			assert.equal(internals.timezoneOffsetSupport, TimezoneOffsetSupport.Broken);
			const timezoneLogs = logs.info.filter(m => m.startsWith("Time-zone offset"));
			assert.equal(timezoneLogs.length, 1);
			assert.match(timezoneLogs[0], /firmware 0x260422 \(HTTP 503, status=Failed to create response body\)/);
			assert.deepEqual(logs.error, []);
			// An HTTP answer means the new unreachable state stays false; the legacy state mirrors it.
			const unreachableIndex = states.findIndex(([id, val]) => id.endsWith("info.unreachable") && val === false);
			const legacyIndex = states.findIndex(([id, val]) => id.endsWith("info.connection") && val === true);
			assert.ok(unreachableIndex >= 0, "A reachable HTTP response must clear info.unreachable.");
			assert.ok(
				legacyIndex > unreachableIndex,
				"The legacy connection state must be written after info.unreachable.",
			);
			assert.ok(!states.some(([id, val]) => id.endsWith("info.unreachable") && val === true));
			assert.ok(!states.some(([id, val]) => id.endsWith("info.connection") && val === false));

			// setting is refused without a valid read
			await internals.setTimezoneOffset(60);
			assert.deepEqual(requests, ["GET /timezone-offset"]);
			assert.equal(logs.warn.length, 1);

			// new firmware: check again, now with a working endpoint
			answer.code = 200;
			answer.body = '{"status":"ok","timezone_offset":1440}';
			internals.updateFirmwareVersion("0x260601");
			await internals.getTimezoneOffset();
			assert.equal(internals.timezoneOffsetSupport, TimezoneOffsetSupport.Supported);
			assert.ok(!states.some(([id]) => id.endsWith("system.timezone_offset")));

			await internals.setTimezoneOffset(60);
			assert.ok(requests.includes("POST /timezone-offset"));
		} finally {
			await close();
		}
	});

	it("treats a 4xx answer as missing endpoint", async () => {
		const { internals, requests, logs, close } = await startDevice({
			code: 404,
			body: "Nothing matches the given URI",
		});
		try {
			await internals.getTimezoneOffset();
			await internals.getTimezoneOffset();
			assert.equal(internals.timezoneOffsetSupport, TimezoneOffsetSupport.Missing);
			assert.equal(requests.length, 1);
			assert.equal(logs.info.filter(m => m.startsWith("Time-zone offset")).length, 1);
			assert.deepEqual(logs.error, []);
		} finally {
			await close();
		}
	});

	it("writes a valid offset to its state", async () => {
		const { internals, states, close } = await startDevice({
			code: 200,
			body: '{"status":"ok","timezone_offset":60}',
		});
		try {
			await internals.getTimezoneOffset();
			assert.equal(internals.timezoneOffsetSupport, TimezoneOffsetSupport.Supported);
			assert.deepEqual(
				states.filter(([id]) => id.endsWith("system.timezone_offset")),
				[["aabbccddeeff.system.timezone_offset", 60]],
			);
		} finally {
			await close();
		}
	});
});

describe("readHeatingLevelPercentage", () => {
	it("accepts value and heating_level_percentage", () => {
		assert.equal(readHeatingLevelPercentage({ status: "ok", value: 60 }), 60);
		assert.equal(readHeatingLevelPercentage({ status: "ok", heating_level_percentage: 40 }), 40);
		assert.equal(readHeatingLevelPercentage({ status: "ok" }), undefined);
		assert.equal(readHeatingLevelPercentage({ status: "ok", value: "100" }), undefined);
	});
});

describe("MillHeaterDevice initialization recovery", () => {
	it("logs errors reported by fire-and-forget state updates", () => {
		const warnings: string[] = [];
		const adapter = {
			log: {
				debug: () => undefined,
				info: () => undefined,
				warn: (message: string) => warnings.push(message),
				error: () => undefined,
			},
			setStateChanged: (
				_id: string,
				_value: ioBroker.StateValue,
				_ack: boolean,
				callback?: (error?: Error | null) => void,
			) => callback?.(new Error("temporary state database failure")),
		} as unknown as ioBroker.Adapter;
		const device = new MillHeaterDevice(
			adapter,
			{ host: "heater.local", pollWhenOff: true },
			{} as MillHeaterDeviceCallbacks,
			5,
			10,
			60,
		);
		const internals = device as unknown as InitializationInternals;
		internals.deviceId = "aabbccddeeff";

		internals.setStateChanged("control-status.current_power", 750);

		assert.equal(warnings.length, 1);
		assert.ok(warnings[0].includes("Failed to update state aabbccddeeff.control-status.current_power"));
		assert.match(warnings[0], /temporary state database failure/);
	});

	function createInitializationDevice(options?: {
		createObjects?: () => Promise<void>;
		setTimeout?: (callback: () => void) => NodeJS.Timeout;
	}): {
		device: MillHeaterDevice;
		internals: InitializationInternals;
	} {
		const adapter = {
			log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
			getObjectAsync: () =>
				Promise.resolve({
					_id: "aabbccddeeff",
					type: "device",
					common: {},
					native: {},
				}),
			extendObject: () => Promise.resolve({ id: "aabbccddeeff" }),
			setStateChanged: () => Promise.resolve({ id: "aabbccddeeff.info.connection", notChanged: false }),
			setTimeout: options?.setTimeout ?? ((callback: () => void) => setTimeout(callback, 10)),
			clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer),
		} as unknown as ioBroker.Adapter;
		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: () => Promise.resolve(true),
			createObjects: options?.createObjects ?? (() => Promise.resolve()),
			onConnectionChanged: () => undefined,
		};
		const device = new MillHeaterDevice(adapter, { host: "192.168.1.2", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as InitializationInternals;
		return { device, internals };
	}

	it("retries initialization after an unexpected setup error", async () => {
		let createAttempts = 0;
		const scheduledCallbacks: Array<() => void> = [];
		const { internals } = createInitializationDevice({
			createObjects: () => {
				createAttempts++;
				return createAttempts === 1
					? Promise.reject(new Error("temporary object database failure"))
					: Promise.resolve();
			},
			setTimeout: callback => {
				scheduledCallbacks.push(callback);
				return {} as NodeJS.Timeout;
			},
		});
		internals.getStatus = () =>
			Promise.resolve({
				modelName: "generic",
				customName: "Test heater",
				version: "1.0.0",
				operationKey: "test",
				macAddress: "AA:BB:CC:DD:EE:FF",
			});
		internals.updateFastData = () => Promise.resolve();
		internals.updateSlowData = () => Promise.resolve();
		internals.startPolling = () => undefined;

		await internals.tryInitialize();

		const initializedAfterFirstAttempt = internals.isInitialized;
		assert.equal(initializedAfterFirstAttempt, false);
		assert.equal(createAttempts, 1);
		assert.equal(scheduledCallbacks.length, 1, "A failed first initialization must schedule a retry.");

		// The scheduled callback starts the next attempt. The test-specific callback is executed
		// synchronously and the async initialization is allowed to finish before asserting the result.
		scheduledCallbacks.shift()?.();
		for (let attempt = 0; attempt < 20 && !internals.isInitialized; attempt++) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}

		assert.equal(createAttempts, 2);
		assert.equal(internals.isInitialized, true, "The second initialization attempt must succeed.");
	});

	it("resumes API requests when a MAC-change setup step fails", async () => {
		const adapter = {
			log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
			getObjectAsync: () =>
				Promise.resolve({
					_id: "aabbccddeeff",
					type: "device",
					common: {},
					native: {},
				}),
			extendObject: () => Promise.resolve({ id: "aabbccddeeff" }),
			setStateChanged: () => Promise.resolve({ id: "aabbccddeeff.info.connection", notChanged: false }),
		} as unknown as ioBroker.Adapter;
		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: target => target.pauseApiRequests().then(() => true),
			createObjects: () => Promise.reject(new Error("temporary object creation failure")),
			onConnectionChanged: () => undefined,
		};
		const device = new MillHeaterDevice(adapter, { host: "192.168.1.2", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as InitializationInternals;
		internals.deviceId = "aabbccddeeff";
		internals.isObjectsCreated = true;

		await assert.rejects(internals.acceptMacAddress("00:11:22:33:44:55"), /temporary object creation failure/);
		assert.equal(internals.apiRequestsPaused, false, "API requests must resume even when object creation fails.");
	});
	it("resumes API requests when MAC identity registration fails", async () => {
		const adapter = {
			log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
			getObjectAsync: () =>
				Promise.resolve({
					_id: "aabbccddeeff",
					type: "device",
					common: {},
					native: {},
				}),
			extendObject: () => Promise.resolve({ id: "aabbccddeeff" }),
			setStateChanged: () => Promise.resolve({ id: "aabbccddeeff.info.connection", notChanged: false }),
		} as unknown as ioBroker.Adapter;
		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: async target => {
				await target.pauseApiRequests();
				throw new Error("temporary identity registration failure");
			},
			createObjects: () => Promise.reject(new Error("Object creation must not be reached.")),
			onConnectionChanged: () => undefined,
		};
		const device = new MillHeaterDevice(adapter, { host: "192.168.1.2", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as InitializationInternals;
		internals.deviceId = "aabbccddeeff";
		internals.isObjectsCreated = true;

		await assert.rejects(
			internals.acceptMacAddress("00:11:22:33:44:55"),
			/temporary identity registration failure/,
		);
		assert.equal(internals.apiRequestsPaused, false, "API requests must resume when MAC registration fails.");
	});

	it("retries initialization when loading the stored thermostat mode fails", async () => {
		let createAttempts = 0;
		let loadAttempts = 0;
		const scheduledCallbacks: Array<() => void> = [];
		const { internals } = createInitializationDevice({
			createObjects: () => {
				createAttempts++;
				return Promise.resolve();
			},
			setTimeout: callback => {
				scheduledCallbacks.push(callback);
				return {} as NodeJS.Timeout;
			},
		});
		internals.getStatus = () =>
			Promise.resolve({
				modelName: "generic",
				customName: "Test heater",
				version: "1.0.0",
				operationKey: "test",
				macAddress: "AA:BB:CC:DD:EE:FF",
			});
		internals.loadThermostatMode = () => {
			loadAttempts++;
			return loadAttempts === 1
				? Promise.reject(new Error("temporary thermostat mode read failure"))
				: Promise.resolve();
		};
		internals.updateFastData = () => Promise.resolve();
		internals.updateSlowData = () => Promise.resolve();
		internals.startPolling = () => undefined;

		await internals.tryInitialize();

		const initializedAfterFirstAttempt = internals.isInitialized;
		assert.equal(initializedAfterFirstAttempt, false);
		assert.equal(internals.isObjectsCreated, false);
		assert.equal(scheduledCallbacks.length, 1);

		scheduledCallbacks.shift()?.();
		for (let attempt = 0; attempt < 20 && !internals.isInitialized; attempt++) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}

		assert.equal(createAttempts, 2, "Object setup must be retried after thermostat mode loading fails.");
		assert.equal(loadAttempts, 2);
		assert.equal(internals.isObjectsCreated, true);
		assert.equal(internals.isInitialized, true);
	});
});

describe("MillHeaterDevice state-write queue overflow", () => {
	it("restores the device value when a write is rejected because the queue is full", async () => {
		const states: Array<[string, ioBroker.StateValue]> = [];
		const warnings: string[] = [];
		const adapter = {
			log: {
				debug: () => undefined,
				info: () => undefined,
				warn: (message: string) => warnings.push(message),
				error: () => undefined,
			},
			setStateChanged: (id: string, value: ioBroker.StateValue) => states.push([id, value]),
		} as unknown as ioBroker.Adapter;
		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: () => Promise.resolve(true),
			createObjects: () => Promise.resolve(),
			onConnectionChanged: () => undefined,
		};
		const device = new MillHeaterDevice(adapter, { host: "test-host", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as StateWriteInternals;
		internals.deviceId = "aabbccddeeff";
		internals.pendingStateChanges = 10;
		internals.storedThermostatMode = "Weekly program";
		internals.callApi = (path, skipIfBusy) => {
			assert.equal(path, "/control-status");
			assert.equal(skipIfBusy, true, "Overflow recovery must not wait for a busy API mutex.");
			return Promise.resolve({ status: "ok", operation_mode: "Weekly program" });
		};

		await device.handleStateChange("control-status.operation_mode", { val: "Off", ack: false } as ioBroker.State);

		assert.deepEqual(states, [["aabbccddeeff.control-status.operation_mode", "Weekly program"]]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /too many pending state changes/);
		assert.equal(internals.pendingStateChanges, 10, "The rejected write must not increase the pending count.");
	});

	it("does not clear the time-zone offset when overflow recovery is skipped", async () => {
		const states: Array<[string, ioBroker.StateValue]> = [];
		const adapter = {
			log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
			setStateChanged: (id: string, value: ioBroker.StateValue) => states.push([id, value]),
		} as unknown as ioBroker.Adapter;
		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: () => Promise.resolve(true),
			createObjects: () => Promise.resolve(),
			onConnectionChanged: () => undefined,
		};
		const device = new MillHeaterDevice(adapter, { host: "test-host", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as StateWriteInternals;
		internals.deviceId = "aabbccddeeff";
		internals.pendingStateChanges = 10;
		internals.timezoneOffsetSupport = TimezoneOffsetSupport.Unknown;
		internals.apiMutex = { isLocked: () => true };
		internals.callApi = async () => {
			throw new Error("A skipped recovery must not call the API.");
		};

		await device.handleStateChange("system.timezone_offset", { val: 3600, ack: false } as ioBroker.State);

		assert.deepEqual(states, [], "A skipped readback must not clear the existing time-zone offset.");
	});
});

describe("MillHeaterDevice shutdown", () => {
	it("logs a failed offline state update during unload", async () => {
		const warnings: string[] = [];
		const adapter = {
			log: {
				debug: () => undefined,
				info: () => undefined,
				warn: (message: string) => warnings.push(message),
				error: () => undefined,
			},
			setState: () => Promise.reject(new Error("state database unavailable")),
		} as unknown as ioBroker.Adapter;
		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: () => Promise.resolve(true),
			createObjects: () => Promise.resolve(),
			onConnectionChanged: () => undefined,
		};
		const device = new MillHeaterDevice(adapter, { host: "test-host", pollWhenOff: true }, callbacks, 5, 10, 60);
		const internals = device as unknown as { deviceId: string | undefined };
		internals.deviceId = "aabbccddeeff";

		await device.unload();

		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /Could not set device offline during shutdown .*state database unavailable/);
	});
});
