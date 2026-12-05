import * as assert from "node:assert/strict";
import { MillHeaterDevice, readHeatingLevelPercentage, type MillHeaterDeviceCallbacks } from "./millHeaterDevice";

/** Private members used by the tests. */
interface DeviceInternals {
	deviceId: string | undefined;
	loadThermostatMode: () => Promise<void>;
	rememberThermostatMode: (mode: string) => void;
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

describe("readHeatingLevelPercentage", () => {
	it("accepts value and heating_level_percentage", () => {
		assert.equal(readHeatingLevelPercentage({ status: "ok", value: 60 }), 60);
		assert.equal(readHeatingLevelPercentage({ status: "ok", heating_level_percentage: 40 }), 40);
		assert.equal(readHeatingLevelPercentage({ status: "ok" }), undefined);
		assert.equal(readHeatingLevelPercentage({ status: "ok", value: "100" }), undefined);
	});
});
