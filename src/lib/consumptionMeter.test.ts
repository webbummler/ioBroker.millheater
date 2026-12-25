import * as assert from "node:assert/strict";
import type { ConsumptionConfig } from "./consumption";
import { ConsumptionMeter } from "./consumptionMeter";

const DEVICE = "aabbccddeeff";
const POWER_ID = "meter.0.plug.power";
const ENERGY_ID = "meter.0.plug.energy";
const MINUTE = 60_000;

const MILL: ConsumptionConfig = {
	powerSource: "mill",
	powerStateId: "",
	energySource: "power",
	energyStateId: "",
};
const EXTERNAL: ConsumptionConfig = { ...MILL, powerSource: "external", powerStateId: POWER_ID };
const EXTERNAL_COUNTER: ConsumptionConfig = { ...MILL, energySource: "external", energyStateId: ENERGY_ID };
const BOTH_EXTERNAL: ConsumptionConfig = {
	...EXTERNAL,
	energySource: "external",
	energyStateId: ENERGY_ID,
};

/** In-memory adapter with a controllable clock and one integration timer. */
class FakeAdapter {
	public readonly namespace = "millheater.0";
	public time = 1_000_000_000_000;
	public readonly objects = new Map<string, Record<string, unknown>>();
	public readonly objectReads: string[] = [];
	public readonly objectWrites: string[] = [];
	public readonly stateWrites: string[] = [];
	public readonly states = new Map<string, ioBroker.State>();
	public readonly logs: string[] = [];
	public readonly subscriptions: string[] = [];
	public readonly foreignWrites: string[] = [];
	public timer: (() => void) | undefined;
	public failWrites = false;

	public readonly log = {
		debug: (): void => undefined,
		info: (message: string): number => this.logs.push(`info: ${message}`),
		warn: (message: string): number => this.logs.push(`warn: ${message}`),
		error: (message: string): number => this.logs.push(`error: ${message}`),
	};

	public constructor() {
		for (const id of ["power", "energy"]) {
			this.objects.set(`${this.namespace}.${DEVICE}.consumption.${id}`, {
				type: "state",
				common: { type: "number" },
				native: {},
			});
		}
		this.objects.set(`${this.namespace}.${DEVICE}.consumption.energy_baseline`, {
			type: "state",
			common: { type: "string", role: "json" },
			native: {},
		});
	}

	public setTimeout(callback: () => void): number {
		this.timer = callback;
		return 1;
	}

	public clearTimeout(): void {
		this.timer = undefined;
	}

	public set(id: string, val: ioBroker.StateValue, q = 0, ack = true): void {
		const previous = this.states.get(id);
		this.states.set(id, {
			val,
			q,
			ack,
			ts: this.time,
			lc: previous && previous.val === val ? previous.lc : this.time,
			from: "",
		} as ioBroker.State);
	}

	public addSource(id: string, unit: string | undefined, val: ioBroker.StateValue): void {
		this.objects.set(id, { type: "state", common: { type: "number", unit }, native: {} });
		this.set(id, val);
	}

	public own(id: string): ioBroker.State | undefined {
		return this.states.get(`${this.namespace}.${DEVICE}.consumption.${id}`);
	}

	public getForeignObjectAsync(id: string): Promise<unknown> {
		this.objectReads.push(id);
		return Promise.resolve(this.objects.get(id) ?? null);
	}

	public getForeignStateAsync(id: string): Promise<unknown> {
		return Promise.resolve(this.states.get(id) ?? null);
	}

	public getObjectAsync(id: string): Promise<unknown> {
		return this.getForeignObjectAsync(`${this.namespace}.${id}`);
	}

	public getStateAsync(id: string): Promise<unknown> {
		return this.getForeignStateAsync(`${this.namespace}.${id}`);
	}

	public extendObject(id: string, part: Record<string, unknown>): Promise<void> {
		const fullId = `${this.namespace}.${id}`;
		this.objectWrites.push(fullId);
		const previous = this.objects.get(fullId) ?? { type: "state", common: {}, native: {} };
		const oldNative = previous.native && typeof previous.native === "object" ? previous.native : {};
		const newNative = part.native && typeof part.native === "object" ? part.native : {};
		this.objects.set(fullId, {
			...previous,
			...part,
			native: { ...oldNative, ...newNative },
		});
		return Promise.resolve();
	}

	public setState(id: string, state: unknown): Promise<void> {
		if (this.failWrites) {
			return Promise.reject(new Error("temporary state database failure"));
		}
		const fullId = `${this.namespace}.${id}`;
		this.stateWrites.push(fullId);
		if (state && typeof state === "object" && "val" in state) {
			const item = state as { val: ioBroker.StateValue; ack?: boolean; q?: number };
			this.set(fullId, item.val, item.q ?? 0, item.ack ?? true);
		} else {
			this.set(fullId, state as ioBroker.StateValue);
		}
		return Promise.resolve();
	}

	public subscribeForeignStatesAsync(id: string): Promise<void> {
		this.subscriptions.push(id);
		return Promise.resolve();
	}
}

/** Waits until queued asynchronous updates have finished. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		await new Promise(resolve => setImmediate(resolve));
	}
}

/**
 * Creates and starts a meter.
 *
 * @param adapter Fake adapter
 * @param config Power and energy settings
 * @returns Started meter
 */
async function startMeter(adapter: FakeAdapter, config: ConsumptionConfig): Promise<ConsumptionMeter> {
	const meter = new ConsumptionMeter(adapter as unknown as ioBroker.Adapter, {
		name: "Office",
		config,
		maxPollGapMs: 80_000,
		now: () => adapter.time,
	});
	await meter.start(DEVICE);
	await settle();
	return meter;
}

/**
 * Lets time pass while running the internal integration timer.
 *
 * @param adapter Fake adapter
 * @param seconds Duration
 */
async function pass(adapter: FakeAdapter, seconds: number): Promise<void> {
	const end = adapter.time + seconds * 1000;
	while (adapter.time < end) {
		adapter.time = Math.min(end, adapter.time + 30_000);
		const timer = adapter.timer;
		adapter.timer = undefined;
		timer?.();
		await settle();
	}
}

/**
 * Sends a confirmed external-state change to the meter.
 *
 * @param adapter Fake adapter
 * @param meter Started meter
 * @param id External state ID
 * @param value New value
 * @param q State quality
 * @param ack Acknowledgement flag
 */
async function changeExternal(
	adapter: FakeAdapter,
	meter: ConsumptionMeter,
	id: string,
	value: ioBroker.StateValue,
	q = 0,
	ack = true,
): Promise<void> {
	adapter.set(id, value, q, ack);
	const state = adapter.states.get(id) ?? null;
	await meter.handleStateChange(id, state);
	await settle();
}

/**
 * Sends a writable consumption-configuration state to the meter.
 *
 * @param adapter Fake adapter
 * @param meter Started meter
 * @param name State name below consumption
 * @param value New setting
 */
async function changeSetting(
	adapter: FakeAdapter,
	meter: ConsumptionMeter,
	name: string,
	value: ioBroker.StateValue,
): Promise<void> {
	const id = `${adapter.namespace}.${DEVICE}.consumption.${name}`;
	adapter.set(id, value, 0, false);
	const state = adapter.states.get(id) ?? null;
	await meter.handleStateChange(id, state);
	await settle();
}

/**
 * Checks selected consumption values.
 *
 * @param adapter - Fake adapter containing the current states.
 * @param expected - Expected values keyed by state ID relative to the device.
 */
function assertStates(adapter: FakeAdapter, expected: Record<string, ioBroker.StateValue>): void {
	const actual = Object.fromEntries(Object.keys(expected).map(id => [id, adapter.own(id)?.val]));
	assert.deepEqual(actual, expected);
}

describe("ConsumptionMeter with Mill power", () => {
	it("publishes the reported power and calculates the cumulative energy", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		assertStates(adapter, { power: null, power_source: "mill", energy_source: "power", power_status: "waiting" });

		for (let i = 0; i <= 120; i++) {
			adapter.time += 30_000;
			meter.onMillPower({ power: 1000 });
			await settle();
		}
		assertStates(adapter, {
			power: 1000,
			power_source: "mill",
			power_status: "ok",
			energy_source: "power",
			energy_status: "ok",
			energy: 1,
		});
		assert.equal(adapter.own("power")?.q, 0);
		assert.equal(adapter.own("energy")?.q, 0);
		await meter.stop();
	});

	it("keeps the last power on an API failure and pauses energy integration", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		adapter.time += 30_000;
		meter.onMillPower({ power: 1200 });
		await settle();
		adapter.time += 30_000;
		meter.onMillPower({ power: 1200 });
		await settle();
		const energyBeforeFailure = adapter.own("energy")?.val;

		adapter.time += 30_000;
		meter.onMillPower({ power: undefined, failed: true });
		await settle();
		assert.equal(adapter.own("power")?.val, 1200);
		assert.equal(adapter.own("power")?.q, 0x41);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		assert.equal(adapter.own("energy")?.val, energyBeforeFailure);
		assert.equal(adapter.own("energy")?.q, 0x41);

		adapter.time += 30_000;
		meter.onMillPower({ power: 1200 });
		await settle();
		assert.equal(adapter.own("power")?.val, 1200);
		assert.equal(adapter.own("power")?.q, 0);
		assert.equal(adapter.own("energy")?.val, energyBeforeFailure);
		await meter.stop();
	});

	it("does not change power because polling is suspended or the heater is off", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		adapter.time += 30_000;
		meter.onMillPower({ power: 800, suspended: true });
		await settle();
		assert.equal(adapter.own("power")?.val, 800);
		assert.equal(adapter.own("power")?.q, 0);
		assert.equal(adapter.own("power_status")?.val, "ok");
		await meter.stop();
	});

	it("does not use Mill power when the selected source is external or disabled", async () => {
		for (const config of [EXTERNAL, { ...MILL, powerSource: "none" as const }]) {
			const adapter = new FakeAdapter();
			const meter = await startMeter(adapter, config);
			meter.onMillPower({ power: 900 });
			await settle();
			assert.equal(adapter.own("power")?.val ?? null, null);
			await meter.stop();
		}
	});
});
describe("ConsumptionMeter with an external power source", () => {
	it("integrates an unchanged external value without polling the external state", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		assert.deepEqual(adapter.subscriptions, [POWER_ID]);
		assertStates(adapter, {
			power: 600,
			power_source: "external",
			power_status: "ok",
			energy_source: "power",
			power_max_age: 0,
		});

		await pass(adapter, 180 * 60);
		assert.equal(adapter.own("energy")?.val, 1.8);
		assert.equal(adapter.subscriptions.length, 1);
		await meter.stop();
	});

	it("stops counting an unchanged positive external power value after its configured age", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await changeSetting(adapter, meter, "power_max_age", 60);

		await pass(adapter, 3 * 60 * 60);

		assert.equal(adapter.own("power")?.val, 600);
		assert.equal(adapter.own("power")?.q, 0x41);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		assert.equal(adapter.own("energy_status")?.val, "unavailable");
		assert.equal(adapter.own("energy")?.q, 0x41);
		assert.ok(Math.abs(Number(adapter.own("energy")?.val) - 0.6) < 1e-9);

		const energyAtExpiry = adapter.own("energy")?.val;
		await pass(adapter, 2 * 60 * 60);
		assert.equal(adapter.own("energy")?.val, energyAtExpiry);
		await meter.stop();
	});

	it("rechecks the timestamp when an unchanged value is written without a state event", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await changeSetting(adapter, meter, "power_max_age", 60);
		await pass(adapter, 30 * 60);

		const previous = adapter.states.get(POWER_ID);
		assert.ok(previous);
		// Simulate a source writing the same value without delivering a state-change event.
		adapter.set(POWER_ID, 600);
		const refreshed = adapter.states.get(POWER_ID);
		assert.ok(refreshed);
		assert.equal(refreshed.lc, previous.lc);
		assert.ok(refreshed.ts > previous.ts);

		await pass(adapter, 45 * 60);
		assert.equal(adapter.own("power_status")?.val, "ok");
		await pass(adapter, 16 * 60);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		assert.ok(Math.abs(Number(adapter.own("energy")?.val) - 0.9) < 1e-9);
		await meter.stop();
	});

	it("does not count the gap when an expired external power source returns", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await changeSetting(adapter, meter, "power_max_age", 60);

		await pass(adapter, 60 * 60);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		assert.equal(adapter.own("energy_status")?.val, "unavailable");
		const energyAtExpiry = adapter.own("energy")?.val;
		assert.ok(Math.abs(Number(energyAtExpiry) - 0.6) < 1e-9);

		await changeExternal(adapter, meter, POWER_ID, 600);
		assert.equal(adapter.own("power_status")?.val, "ok");
		assert.equal(adapter.own("energy_status")?.val, "ok");
		assert.equal(adapter.own("energy")?.val, energyAtExpiry);

		await pass(adapter, 30 * 60);
		assert.ok(Math.abs(Number(adapter.own("energy")?.val) - 0.9) < 1e-9);
		await meter.stop();
	});

	it("re-reads an expired value when the age limit changes and rejects invalid limits", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await changeSetting(adapter, meter, "power_max_age", 60);

		await pass(adapter, 60 * 60);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		const energyAtExpiry = adapter.own("energy")?.val;
		assert.ok(Math.abs(Number(energyAtExpiry) - 0.6) < 1e-9);

		// The old source timestamp is valid under the increased limit; re-reading restarts from now.
		await changeSetting(adapter, meter, "power_max_age", 120);
		assert.equal(adapter.own("power_max_age")?.val, 120);
		assert.equal(adapter.own("power_status")?.val, "ok");
		assert.equal(adapter.own("energy_status")?.val, "ok");
		assert.equal(adapter.own("energy")?.val, energyAtExpiry);

		for (const invalid of [-1, 1.5, 1441, "30"]) {
			await changeSetting(adapter, meter, "power_max_age", invalid);
			assert.equal(adapter.own("power_max_age")?.val, 120);
			assert.equal(adapter.own("power_max_age")?.ack, true);
		}
		assert.ok(adapter.logs.some(message => message.includes("Invalid maximum age of external power")));

		await pass(adapter, 30 * 60);
		assert.equal(adapter.own("power_status")?.val, "ok");
		assert.ok(Math.abs(Number(adapter.own("energy")?.val) - 0.9) < 1e-9);
		await meter.stop();
	});

	it("does not expire an external power source that remains at zero watts", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 0);
		const meter = await startMeter(adapter, EXTERNAL);
		await changeSetting(adapter, meter, "power_max_age", 1);

		await pass(adapter, 3 * 60 * 60);

		assert.equal(adapter.own("power")?.val, 0);
		assert.equal(adapter.own("power")?.q, 0);
		assert.equal(adapter.own("power_status")?.val, "ok");
		assert.equal(adapter.own("energy")?.val, 0);
		assert.equal(adapter.own("energy")?.q, 0);
		assert.equal(adapter.own("energy_status")?.val, "ok");
		await meter.stop();
	});

	it("converts kW to W and integrates the selected external power", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "kW", 1.2);
		const meter = await startMeter(adapter, EXTERNAL);
		assert.equal(adapter.own("power")?.val, 1200);
		await pass(adapter, 30);
		assert.equal(adapter.own("energy")?.val, 0.01);
		await meter.stop();
	});

	it("uses only acknowledged, good-quality numeric values with a matching unit", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await changeExternal(adapter, meter, POWER_ID, 650, 0, false);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		assert.equal(adapter.own("power")?.val, 600);
		assert.equal(adapter.own("power")?.q, 0x41);

		await changeExternal(adapter, meter, POWER_ID, 650, 0x42, true);
		assert.equal(adapter.own("power_status")?.val, "unavailable");
		assert.equal(adapter.own("power")?.val, 600);
		assert.equal(adapter.own("power")?.q, 0x41);

		adapter.objects.set(POWER_ID, { type: "state", common: { type: "number", unit: "A" }, native: {} });
		await changeExternal(adapter, meter, POWER_ID, 650);
		assert.equal(adapter.own("power_status")?.val, "invalid");
		assert.equal(adapter.own("power")?.val, 600);
		assert.equal(adapter.own("power")?.q, 0x41);
		await meter.stop();
	});

	it("does not inspect the external adapter connection state", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		adapter.set("system.adapter.meter.0.alive", false);
		adapter.set("meter.0.info.connection", false);
		const meter = await startMeter(adapter, EXTERNAL);
		assert.equal(adapter.own("power_status")?.val, "ok");
		assert.equal(adapter.own("power")?.val, 600);
		await meter.stop();
	});

	it("marks a missing or unconfigured source and keeps the previous numeric value", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, EXTERNAL);
		assert.equal(adapter.own("power_status")?.val, "missing");
		assert.equal(adapter.own("power")?.val, null);
		await meter.stop();

		const noIdAdapter = new FakeAdapter();
		const noId = await startMeter(noIdAdapter, { ...EXTERNAL, powerStateId: "" });
		assert.equal(noIdAdapter.own("power_status")?.val, "not_configured");
		await noId.stop();
	});

	it("does not count energy while the external source is invalid and resumes from a fresh baseline", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await pass(adapter, 30);
		const beforeFailure = Number(adapter.own("energy")?.val);

		await changeExternal(adapter, meter, POWER_ID, 600, 0x42);
		assert.equal(adapter.own("power")?.val, 600);
		assert.equal(adapter.own("power")?.q, 0x41);
		const afterFailure = Number(adapter.own("energy")?.val);
		assert.ok(afterFailure >= beforeFailure);
		await pass(adapter, 90);
		assert.equal(adapter.own("energy")?.val, afterFailure);

		await changeExternal(adapter, meter, POWER_ID, 900);
		assert.equal(adapter.own("power")?.val, 900);
		assert.equal(adapter.own("power_status")?.val, "ok");
		const afterRecovery = Number(adapter.own("energy")?.val);
		await pass(adapter, 30);
		assert.ok(Number(adapter.own("energy")?.val) > afterRecovery);
		await meter.stop();
	});
});
describe("ConsumptionMeter with an external energy counter", () => {
	it("matches fully qualified consumption and selected external state IDs", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		adapter.addSource(ENERGY_ID, "kWh", 4);
		const meter = await startMeter(adapter, BOTH_EXTERNAL);
		const deviceState = (id: string): string => `${adapter.namespace}.${DEVICE}.${id}`;
		const ownState = (id: string): string => deviceState(`consumption.${id}`);

		assert.equal(meter.usesState(ownState("power_source")), true);
		assert.equal(meter.usesState(ownState("power_source_id")), true);
		assert.equal(meter.usesState(ownState("energy_source")), true);
		assert.equal(meter.usesState(ownState("energy_source_id")), true);
		assert.equal(meter.usesState(ownState("reset_energy_counter")), true);
		assert.equal(meter.usesState(POWER_ID), true);
		assert.equal(meter.usesState(ENERGY_ID), true);
		assert.equal(meter.usesState(deviceState("control-status.current_power")), false);
		assert.equal(meter.usesState("meter.0.plug.unselected"), false);
		await meter.stop();
	});

	it("uses the external counter independently of the power source", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, { ...MILL, energySource: "external", energyStateId: ENERGY_ID });
		assert.equal(adapter.own("power_source")?.val, "mill");
		assert.equal(adapter.own("energy_source")?.val, "external");
		assert.equal(adapter.own("energy")?.val, 0);

		await changeExternal(adapter, meter, ENERGY_ID, 50_600);
		assert.equal(adapter.own("energy")?.val, 0.6);
		await meter.stop();
	});

	it("does not calculate energy from power when an external energy counter is selected", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, BOTH_EXTERNAL);
		await pass(adapter, 180);
		assert.equal(adapter.own("power")?.val, 600);
		assert.equal(adapter.own("energy")?.val, 0);
		await changeExternal(adapter, meter, ENERGY_ID, 50_600);
		assert.equal(adapter.own("energy")?.val, 0.6);
		await meter.stop();
	});

	it("does not calculate energy when power is disabled and energy is selected from power", async () => {
		const adapter = new FakeAdapter();
		const disabledPower: ConsumptionConfig = { ...MILL, powerSource: "none" };
		const meter = await startMeter(adapter, disabledPower);

		assert.equal(adapter.own("power_status")?.val, "inactive");
		assert.equal(adapter.own("energy_status")?.val, "inactive");
		meter.onMillPower({ power: 600 });
		await settle();
		adapter.time += MINUTE;
		meter.onMillPower({ power: 600 });
		await settle();

		assert.equal(adapter.own("energy")?.val, 0);
		assert.equal(adapter.own("energy_status")?.val, "inactive");
		await meter.stop();
	});

	it("can count only an external energy counter with power disabled", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "kWh", 100);
		const meter = await startMeter(adapter, {
			...MILL,
			powerSource: "none",
			energySource: "external",
			energyStateId: ENERGY_ID,
		});
		assert.equal(adapter.own("power_status")?.val, "inactive");
		assert.equal(adapter.own("energy")?.val, 0);
		await changeExternal(adapter, meter, ENERGY_ID, 100.25);
		assert.equal(adapter.own("energy")?.val, 0.25);
		await meter.stop();
	});

	it("restores the external counter baseline after a restart", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const first = await startMeter(adapter, EXTERNAL_COUNTER);
		await changeExternal(adapter, first, ENERGY_ID, 50_500);
		assert.equal(adapter.own("energy")?.val, 0.5);
		const stored = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(stored.counterId, ENERGY_ID);
		assert.equal(stored.value, 50.5);
		assert.equal(stored.ts, adapter.time);
		await first.stop();

		adapter.time += 15 * MINUTE;
		adapter.set(ENERGY_ID, 54_000);
		const second = await startMeter(adapter, EXTERNAL_COUNTER);
		assert.equal(adapter.own("energy")?.val, 4);
		await second.stop();
	});

	it("replaces the baseline when the selected external counter ID changes at runtime", async () => {
		const adapter = new FakeAdapter();
		const nextEnergyId = "meter.0.plug.energy2";
		adapter.addSource(ENERGY_ID, "kWh", 100);
		adapter.addSource(nextEnergyId, "kWh", 200);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);

		await changeExternal(adapter, meter, ENERGY_ID, 101);
		assert.equal(adapter.own("energy")?.val, 1);

		await changeSetting(adapter, meter, "energy_source_id", nextEnergyId);
		assert.equal(adapter.own("energy")?.val, 1);
		let stored = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(stored.counterId, nextEnergyId);
		assert.equal(stored.value, 200);

		await changeExternal(adapter, meter, ENERGY_ID, 103);
		assert.equal(adapter.own("energy")?.val, 1);
		await changeExternal(adapter, meter, nextEnergyId, 200.5);
		assert.equal(adapter.own("energy")?.val, 1.5);
		stored = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(stored.counterId, nextEnergyId);
		assert.equal(stored.value, 200.5);
		await meter.stop();
	});

	it("discards a stored baseline that belongs to a different external counter", async () => {
		const adapter = new FakeAdapter();
		const nextEnergyId = "meter.0.plug.energy2";
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		adapter.addSource(nextEnergyId, "Wh", 100_000);
		adapter.set(
			`${adapter.namespace}.${DEVICE}.consumption.energy_baseline`,
			JSON.stringify({ counterId: ENERGY_ID, value: 49, ts: adapter.time - MINUTE }),
		);
		const meter = await startMeter(adapter, { ...EXTERNAL_COUNTER, energyStateId: nextEnergyId });

		assert.equal(adapter.own("energy")?.val, 0);
		const stored = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(stored.counterId, nextEnergyId);
		assert.equal(stored.value, 100);
		await changeExternal(adapter, meter, nextEnergyId, 100_500);
		assert.equal(adapter.own("energy")?.val, 0.5);
		await meter.stop();
	});

	it("does not rewrite an empty baseline on restart when no external counter is selected", async () => {
		const adapter = new FakeAdapter();
		const first = await startMeter(adapter, MILL);
		const baselineId = `${adapter.namespace}.${DEVICE}.consumption.energy_baseline`;
		const writesAfterFirstStart = adapter.stateWrites.filter(id => id === baselineId).length;
		assert.equal(adapter.own("energy_baseline")?.val, "null");
		await first.stop();

		const second = await startMeter(adapter, MILL);
		assert.equal(adapter.stateWrites.filter(id => id === baselineId).length, writesAfterFirstStart);
		await second.stop();
	});

	it("does not route its own baseline state as a configuration input", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);
		const baselineId = `${adapter.namespace}.${DEVICE}.consumption.energy_baseline`;
		assert.equal(meter.usesState(baselineId), false);
		await meter.stop();
	});

	it("stores the changed baseline in its JSON state before updating total energy", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);
		const baselineId = `${adapter.namespace}.${DEVICE}.consumption.energy_baseline`;
		const energyId = `${adapter.namespace}.${DEVICE}.consumption.energy`;
		const baselineWritesBefore = adapter.stateWrites.filter(id => id === baselineId).length;
		const energyWritesBefore = adapter.stateWrites.filter(id => id === energyId).length;
		const writesBefore = adapter.stateWrites.length;

		await changeExternal(adapter, meter, ENERGY_ID, 50_500);

		const stored = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.deepEqual(stored, { counterId: ENERGY_ID, value: 50.5, ts: adapter.time });
		const newWrites = adapter.stateWrites.slice(writesBefore);
		const baselineWrite = newWrites.indexOf(baselineId);
		const energyWrite = newWrites.indexOf(energyId);
		assert.ok(baselineWrite >= 0, "The changed baseline should be written.");
		assert.ok(energyWrite > baselineWrite, "The baseline must be persisted before the total energy.");
		assert.equal(adapter.stateWrites.filter(id => id === baselineId).length, baselineWritesBefore + 1);
		assert.equal(adapter.stateWrites.filter(id => id === energyId).length, energyWritesBefore + 1);
		assert.ok(!adapter.objectReads.includes(baselineId));
		assert.ok(!adapter.objectWrites.includes(baselineId));
		await meter.stop();
	});

	it("does not write the baseline state when the external counter has not advanced", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);
		const baselineId = `${adapter.namespace}.${DEVICE}.consumption.energy_baseline`;
		const writesBefore = adapter.stateWrites.filter(id => id === baselineId).length;

		adapter.time += MINUTE;
		await changeExternal(adapter, meter, ENERGY_ID, 50_000);
		await changeExternal(adapter, meter, ENERGY_ID, 49_995);

		assert.equal(adapter.stateWrites.filter(id => id === baselineId).length, writesBefore);
		await meter.stop();
	});

	it("restores temporary counter-reset recovery information after a restart", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const first = await startMeter(adapter, EXTERNAL_COUNTER);
		await changeExternal(adapter, first, ENERGY_ID, 51_000);
		await changeExternal(adapter, first, ENERGY_ID, 0);
		assert.equal(adapter.own("energy")?.val, 1);
		const stored = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(stored.beforeReset, 51);
		assert.equal(stored.counterId, ENERGY_ID);
		await first.stop();

		adapter.time += MINUTE;
		const second = await startMeter(adapter, EXTERNAL_COUNTER);
		await changeExternal(adapter, second, ENERGY_ID, 51_200);
		assert.equal(adapter.own("energy")?.val, 1.2);
		const recovered = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(recovered.beforeReset, undefined);
		assert.equal(recovered.counterId, ENERGY_ID);
		await second.stop();
	});

	it("never counts backwards after an external counter reset", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);
		await changeExternal(adapter, meter, ENERGY_ID, 51_000);
		assert.equal(adapter.own("energy")?.val, 1);
		await changeExternal(adapter, meter, ENERGY_ID, 0);
		assert.equal(adapter.own("energy")?.val, 1);
		await changeExternal(adapter, meter, ENERGY_ID, 200);
		assert.equal(adapter.own("energy")?.val, 1.2);
		await meter.stop();
	});

	it("does not replace a failed external counter with a power calculation", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		adapter.addSource(ENERGY_ID, "Wh", 50_000);
		const meter = await startMeter(adapter, BOTH_EXTERNAL);
		await changeExternal(adapter, meter, ENERGY_ID, 50_000, 0x42);
		assert.equal(adapter.own("energy_status")?.val, "unavailable");
		assert.equal(adapter.own("energy")?.val, 0);
		assert.equal(adapter.own("energy")?.q, 0x41);
		await pass(adapter, 60);
		assert.equal(adapter.own("energy")?.val, 0);
		await meter.stop();
	});
});

describe("ConsumptionMeter configuration and reset", () => {
	it("ignores stored external IDs unless the corresponding source is external", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		await changeSetting(adapter, meter, "power_source_id", POWER_ID);
		await changeSetting(adapter, meter, "energy_source_id", ENERGY_ID);
		assert.equal(adapter.own("power_source")?.val, "mill");
		assert.equal(adapter.own("energy_source")?.val, "power");
		assert.deepEqual(adapter.subscriptions, []);
		await meter.stop();
	});

	it("switches the power source without changing the original Mill data point", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 700);
		const meter = await startMeter(adapter, MILL);
		adapter.time += 30_000;
		meter.onMillPower({ power: 2000 });
		await settle();
		await changeSetting(adapter, meter, "power_source_id", POWER_ID);
		await changeSetting(adapter, meter, "power_source", "external");
		assert.equal(adapter.own("power")?.val, 700);
		assert.equal(adapter.own("power_source")?.val, "external");
		assert.ok(adapter.subscriptions.includes(POWER_ID));
		await meter.stop();
	});

	it("resets only the internal total and establishes a new external counter baseline", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "kWh", 100);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);
		await changeExternal(adapter, meter, ENERGY_ID, 101);
		assert.equal(adapter.own("energy")?.val, 1);
		await meter.resetEnergyCounter();
		assert.equal(adapter.own("energy")?.val, 0);
		assert.equal(adapter.own("energy_status")?.val, "ok");
		assert.equal(adapter.states.get(ENERGY_ID)?.val, 101);
		const baseline = JSON.parse(String(adapter.own("energy_baseline")?.val)) as Record<string, unknown>;
		assert.equal(baseline.counterId, ENERGY_ID);
		assert.equal(baseline.value, 101);
		assert.deepEqual(adapter.foreignWrites, []);
		await changeExternal(adapter, meter, ENERGY_ID, 101.5);
		assert.equal(adapter.own("energy")?.val, 0.5);
		await meter.stop();
	});

	it("clears the previous external baseline when a reset cannot read the counter", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(ENERGY_ID, "kWh", 100);
		const meter = await startMeter(adapter, EXTERNAL_COUNTER);
		await changeExternal(adapter, meter, ENERGY_ID, 101);
		assert.equal(adapter.own("energy")?.val, 1);

		adapter.objects.delete(ENERGY_ID);
		await meter.resetEnergyCounter();
		assert.equal(adapter.own("energy")?.val, 0);
		assert.equal(adapter.own("energy_status")?.val, "missing");
		assert.equal(adapter.own("energy")?.q, 0x41);
		assert.equal(adapter.own("energy_baseline")?.val, "null");

		adapter.addSource(ENERGY_ID, "kWh", 102);
		await changeExternal(adapter, meter, ENERGY_ID, 102);
		assert.equal(adapter.own("energy")?.val, 0);
		await changeExternal(adapter, meter, ENERGY_ID, 102.5);
		assert.equal(adapter.own("energy")?.val, 0.5);
		await meter.stop();
	});

	it("handles the reset button as a writable state and restores it to false", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		await changeSetting(adapter, meter, "reset_energy_counter", true);
		assert.equal(adapter.own("energy")?.val, 0);
		assert.equal(adapter.own("reset_energy_counter")?.val, false);
		await meter.stop();
	});

	it("keeps the last power and energy values when the meter stops", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		adapter.time += 30_000;
		meter.onMillPower({ power: 800 });
		await settle();
		await meter.stop();
		assert.equal(adapter.own("power")?.val, 800);
		assert.equal(adapter.own("power")?.q, 0x41);
		assert.equal(adapter.own("power_status")?.val, "inactive");
		assert.equal(adapter.own("energy")?.q, 0x41);
	});

	it("finishes the held external-power interval when its source is changed", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await pass(adapter, 60);
		const before = Number(adapter.own("energy")?.val);

		adapter.time += 30_000;
		await changeSetting(adapter, meter, "power_source", "mill");
		assert.equal(adapter.own("power_source")?.val, "mill");
		assert.ok(Math.abs(Number(adapter.own("energy")?.val) - before - 0.005) < 1e-9);
		await meter.stop();
	});

	it("starts Mill-power integration from the reset time", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		meter.onMillPower({ power: 600 });
		await settle();
		adapter.time += MINUTE;
		meter.onMillPower({ power: 600 });
		await settle();
		assert.equal(adapter.own("energy")?.val, 0.01);

		await meter.resetEnergyCounter();
		assert.equal(adapter.own("energy")?.val, 0);
		adapter.time += 30_000;
		meter.onMillPower({ power: 600 });
		await settle();
		assert.ok(Math.abs(Number(adapter.own("energy")?.val) - 0.005) < 1e-9);
		await meter.stop();
	});

	it("starts external-power integration from the reset time", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		await pass(adapter, 60);
		assert.equal(adapter.own("energy")?.val, 0.01);

		await meter.resetEnergyCounter();
		assert.equal(adapter.own("energy")?.val, 0);
		await pass(adapter, 30);
		assert.equal(adapter.own("energy")?.val, 0.005);
		await meter.stop();
	});

	it("keeps foreign subscriptions active when a meter changes source or stops", async () => {
		const adapter = new FakeAdapter();
		const nextPowerId = "meter.0.plug.power2";
		adapter.addSource(POWER_ID, "W", 700);
		adapter.addSource(nextPowerId, "W", 800);
		adapter.addSource(ENERGY_ID, "kWh", 4);
		const meter = await startMeter(adapter, BOTH_EXTERNAL);

		assert.deepEqual(new Set(adapter.subscriptions), new Set([POWER_ID, ENERGY_ID]));
		await changeSetting(adapter, meter, "power_source_id", nextPowerId);
		assert.deepEqual(new Set(adapter.subscriptions), new Set([POWER_ID, ENERGY_ID, nextPowerId]));

		await meter.stop();
		assert.deepEqual(new Set(adapter.subscriptions), new Set([POWER_ID, ENERGY_ID, nextPowerId]));
	});
});
