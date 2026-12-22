import * as assert from "node:assert/strict";
import type { ConsumptionConfig } from "./consumption";
import { ConsumptionMeter, EXTERNAL_CHECK_INTERVAL_MS, type MillPowerReport } from "./consumptionMeter";

const DEVICE = "aabbccddeeff";
const POWER_ID = "meter.0.plug.power";
const ENERGY_ID = "meter.0.plug.energy";
const MINUTE = 60_000;

const MILL: ConsumptionConfig = { powerSource: "mill", powerStateId: "", energyStateId: "", energyUnit: "auto" };
const EXTERNAL: ConsumptionConfig = { ...MILL, powerSource: "external", powerStateId: POWER_ID };
const COUNTER: ConsumptionConfig = { ...EXTERNAL, energyStateId: ENERGY_ID };

/** In-memory adapter with a controllable clock. */
class FakeAdapter {
	public readonly namespace = "millheater.0";
	public time = 1_000_000_000_000;
	public readonly objects = new Map<string, Record<string, unknown>>();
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
		this.objects.set(`${this.namespace}.${DEVICE}.consumption.external_counter_reading`, {
			type: "state",
			common: {},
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

	public set(id: string, val: ioBroker.StateValue, q = 0): void {
		const previous = this.states.get(id);
		this.states.set(id, {
			val,
			q,
			ack: true,
			ts: this.time,
			lc: previous && previous.val === val ? previous.lc : this.time,
			from: "",
		} as ioBroker.State);
	}

	public addSource(id: string, unit: string | undefined, val: ioBroker.StateValue): void {
		this.objects.set(id, { type: "state", common: { unit }, native: {} });
		this.set(id, val);
	}

	public own(id: string): ioBroker.State | undefined {
		return this.states.get(`${this.namespace}.${DEVICE}.consumption.${id}`);
	}

	public getForeignObjectAsync(id: string): Promise<unknown> {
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
		this.objects.set(fullId, { ...this.objects.get(fullId), ...part });
		return Promise.resolve();
	}

	public setState(id: string, val: ioBroker.StateValue): Promise<void> {
		this.set(`${this.namespace}.${id}`, val);
		return Promise.resolve();
	}

	public setStateChangedAsync(id: string, state: { val: ioBroker.StateValue; q: number }): Promise<void> {
		if (this.failWrites) {
			return Promise.reject(new Error("temporary state database failure"));
		}
		const old = this.states.get(`${this.namespace}.${id}`);
		if (old?.val !== state.val || Number(old.q) !== state.q) {
			this.set(`${this.namespace}.${id}`, state.val, state.q);
		}
		return Promise.resolve();
	}

	public subscribeForeignStatesAsync(id: string): Promise<void> {
		this.subscriptions.push(id);
		return Promise.resolve();
	}
}

/** Waits until all queued asynchronous updates have finished. */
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
 * @param maxAgeMs Age limit of external values
 * @returns Started meter
 */
async function startMeter(adapter: FakeAdapter, config: ConsumptionConfig, maxAgeMs = 0): Promise<ConsumptionMeter> {
	const meter = new ConsumptionMeter(adapter as unknown as ioBroker.Adapter, {
		name: "Office",
		config,
		maxPollGapMs: 80_000,
		maxAgeMs,
		now: () => adapter.time,
	});
	await meter.start(DEVICE);
	await settle();
	return meter;
}

/**
 * Lets time pass with the regular checks of the external source.
 *
 * @param adapter Fake adapter
 * @param minutes Duration
 */
async function pass(adapter: FakeAdapter, minutes: number): Promise<void> {
	const end = adapter.time + minutes * MINUTE;
	while (adapter.time < end) {
		adapter.time += EXTERNAL_CHECK_INTERVAL_MS;
		adapter.timer?.();
		await settle();
	}
}

/**
 * Checks the published values.
 *
 * @param adapter Fake adapter
 * @param expected Expected values by state name
 */
function assertStates(adapter: FakeAdapter, expected: Record<string, ioBroker.StateValue>): void {
	const actual = Object.fromEntries(Object.keys(expected).map(id => [id, adapter.own(id)?.val]));
	assert.deepEqual(actual, expected);
}

describe("ConsumptionMeter with the Mill device as source", () => {
	/**
	 * Reports one poll and advances the clock.
	 *
	 * @param adapter Fake adapter
	 * @param meter Started meter
	 * @param report Reported value
	 * @param seconds Time since the previous poll
	 */
	async function poll(
		adapter: FakeAdapter,
		meter: ConsumptionMeter,
		report: MillPowerReport,
		seconds = 30,
	): Promise<void> {
		adapter.time += seconds * 1000;
		meter.onMillPower(report);
		await settle();
	}

	it("publishes the reported power and calculates the energy", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		assertStates(adapter, { power: null, power_status: "waiting", energy: 0 });

		for (let i = 0; i <= 120; i++) {
			await poll(adapter, meter, { power: 1000 });
		}
		assertStates(adapter, {
			power: 1000,
			power_source: "mill",
			power_status: "ok",
			energy: 1,
			energy_source: "mill_calculated",
			energy_status: "ok",
			external_counter_reading: null,
		});
		assert.deepEqual(adapter.logs, []);
		assert.equal(adapter.timer, undefined);
	});

	it("adds nothing for the time in which the device did not answer", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		await poll(adapter, meter, { power: 1200 });
		await poll(adapter, meter, { power: 1200 });
		assertStates(adapter, { energy: 0.01 });

		await poll(adapter, meter, { power: undefined, failed: true });
		assertStates(adapter, { power: null, power_status: "unavailable", energy: 0.01, energy_status: "unavailable" });
		assert.equal(adapter.own("power")?.q, 0x41);

		await poll(adapter, meter, { power: 1200 });
		assertStates(adapter, { power: 1200, power_status: "ok", energy: 0.01 });
		// A gap without a reported failure, e.g. a suspended host
		await poll(adapter, meter, { power: 1200 }, 3600);
		assertStates(adapter, { energy: 0.01 });
	});

	it("rejects missing and implausible values", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		for (const power of [undefined, -50, 60_000]) {
			await poll(adapter, meter, { power });
			assertStates(adapter, { power: null, power_status: "invalid", energy: 0 });
		}
	});

	it("counts up to the last poll and shows that polling is suspended", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		await poll(adapter, meter, { power: 1200 });
		await poll(adapter, meter, { power: 1200, suspended: true });
		assertStates(adapter, { power: null, power_status: "inactive", energy: 0.01, energy_status: "inactive" });
		await poll(adapter, meter, { power: 1200 });
		assertStates(adapter, { power: 1200, power_status: "ok", energy: 0.01 });
	});

	it("continues the stored energy after a restart without counting the downtime", async () => {
		const adapter = new FakeAdapter();
		const first = await startMeter(adapter, MILL);
		await poll(adapter, first, { power: 1200 });
		await poll(adapter, first, { power: 1200 });
		await first.stop();
		assertStates(adapter, { power: null, power_status: "inactive", energy: 0.01 });
		first.onMillPower({ power: 1200 });
		await settle();
		assertStates(adapter, { power: null });

		const second = await startMeter(adapter, MILL);
		await poll(adapter, second, { power: 1200 });
		assertStates(adapter, { energy: 0.01 });
		await poll(adapter, second, { power: 1200 });
		assertStates(adapter, { energy: 0.02 });
	});

	it("logs a failing database once and counts nothing twice", async () => {
		const adapter = new FakeAdapter();
		const meter = await startMeter(adapter, MILL);
		adapter.failWrites = true;
		await poll(adapter, meter, { power: 1200 });
		await poll(adapter, meter, { power: 1200 });
		assert.equal(adapter.logs.length, 1);
		assert.match(adapter.logs[0], /temporary state database failure/);
		adapter.failWrites = false;
		await poll(adapter, meter, { power: 1200 });
		assertStates(adapter, { power: 1200, power_status: "ok" });
	});
});

describe("ConsumptionMeter with an external power data point", () => {
	it("keeps counting while the value does not change", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		assert.deepEqual(adapter.subscriptions, [POWER_ID]);
		assert.equal(meter.usesState(POWER_ID), true);
		assert.equal(meter.usesState(ENERGY_ID), false);

		await pass(adapter, 180);
		assertStates(adapter, {
			power: 600,
			power_source: "external",
			power_status: "ok",
			energy: 1.8,
			energy_source: "external_calculated",
			energy_status: "ok",
		});
		// The value of the Mill device must not mix in.
		meter.onMillPower({ power: 1500 });
		await settle();
		assertStates(adapter, { power: 600 });
		assert.equal(adapter.logs.length, 1);
		assert.match(adapter.logs[0], /^info: External power data point meter\.0\.plug\.power of Office provides/);
	});

	it("follows a change immediately", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "kW", 0);
		const meter = await startMeter(adapter, EXTERNAL);
		adapter.time += 15_000;
		adapter.set(POWER_ID, 1.2);
		meter.checkExternal();
		meter.checkExternal();
		await settle();
		assertStates(adapter, { power: 1200, energy: 0 });
		await pass(adapter, 0.5);
		assertStates(adapter, { energy: 0.01 });
	});

	it("shows a failure once and neither writes 0 nor falls back to the Mill value", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		adapter.objects.set("system.adapter.meter.0", { type: "instance", common: { mode: "daemon" } });
		adapter.set("system.adapter.meter.0.alive", true);
		const meter = await startMeter(adapter, EXTERNAL);
		await pass(adapter, 10);
		assertStates(adapter, { energy: 0.1 });

		adapter.set("system.adapter.meter.0.alive", false);
		meter.onMillPower({ power: 1500 });
		await pass(adapter, 60);
		assertStates(adapter, { power: null, power_status: "unavailable", energy: 0.1, energy_status: "unavailable" });
		const warnings = adapter.logs.filter(line => line.startsWith("warn"));
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /instance meter\.0 is not running/);

		adapter.set("system.adapter.meter.0.alive", true);
		await pass(adapter, 10);
		assertStates(adapter, { power: 600, power_status: "ok" });
		assert.equal(adapter.logs.length, 3);
		// The first check after the failure only sets a new starting point.
		assert.equal(adapter.own("energy")?.val, 0.195);
	});

	it("recognizes offline devices, bad quality, missing objects and unusable values", async () => {
		const adapter = new FakeAdapter();
		await startMeter(adapter, EXTERNAL);
		assertStates(adapter, { power: null, power_status: "missing" });

		const expectStatus = async (status: string): Promise<void> => {
			await pass(adapter, 0.5);
			assertStates(adapter, { power_status: status, power: status === "ok" ? 600 : null });
		};
		adapter.addSource(POWER_ID, "W", 600);
		await expectStatus("ok");

		adapter.objects.set("meter.0.plug", {
			type: "device",
			common: { statusStates: { onlineId: "meter.0.plug.online" } },
		});
		adapter.set("meter.0.plug.online", false);
		await expectStatus("unavailable");
		adapter.set("meter.0.plug.online", true);
		await expectStatus("ok");

		// IDs relative to the device object
		adapter.objects.set("meter.0.plug", {
			type: "device",
			common: { statusStates: { offlineId: "unreachable" } },
		});
		adapter.set("meter.0.plug.unreachable", 1);
		await expectStatus("unavailable");
		adapter.set("meter.0.plug.unreachable", 0);
		await expectStatus("ok");

		adapter.set("meter.0.info.connection", false);
		await expectStatus("unavailable");
		// Text values are used for client lists and do not describe a failure.
		adapter.set("meter.0.info.connection", "");
		await expectStatus("ok");

		adapter.set(POWER_ID, 600, 0x42);
		await expectStatus("unavailable");
		adapter.set(POWER_ID, null);
		await expectStatus("unavailable");
		adapter.set(POWER_ID, -300);
		await expectStatus("invalid");
		adapter.set(POWER_ID, "on");
		await expectStatus("invalid");
		adapter.set(POWER_ID, "600");
		await expectStatus("ok");
		adapter.addSource(POWER_ID, "A", 600);
		await expectStatus("invalid");
	});

	it("applies an age limit only if one is configured", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		await startMeter(adapter, EXTERNAL, 10 * MINUTE);
		await pass(adapter, 9);
		assertStates(adapter, { power_status: "ok" });
		// An update with the same value counts as a sign of life.
		adapter.set(POWER_ID, 600);
		await pass(adapter, 9);
		assertStates(adapter, { power_status: "ok" });
		await pass(adapter, 2);
		assertStates(adapter, { power: null, power_status: "outdated" });
	});

	it("reads through an alias and checks the connection of its source", async () => {
		const adapter = new FakeAdapter();
		const alias = "alias.0.heater.power";
		adapter.addSource(alias, "W", 600);
		adapter.objects.set(alias, {
			type: "state",
			common: { unit: "W", alias: { id: { read: POWER_ID, write: "" } } },
		});
		await startMeter(adapter, { ...EXTERNAL, powerStateId: alias });
		assertStates(adapter, { power_status: "missing" });
		adapter.addSource(POWER_ID, "W", 600);
		await pass(adapter, 0.5);
		assertStates(adapter, { power_status: "ok" });
		adapter.set("meter.0.info.connection", false);
		await pass(adapter, 0.5);
		assertStates(adapter, { power_status: "unavailable" });
	});

	it("refuses own states, wildcards and a missing selection without subscribing", async () => {
		for (const [powerStateId, status] of [
			["", "not_configured"],
			["meter.0.*", "invalid"],
			[`millheater.0.${DEVICE}.consumption.power`, "invalid"],
		]) {
			const adapter = new FakeAdapter();
			await startMeter(adapter, { ...EXTERNAL, powerStateId });
			assertStates(adapter, { power: null, power_status: status });
			assert.deepEqual(adapter.subscriptions, []);
			assert.equal(adapter.logs.length, 1);
		}
	});

	it("stops checking after stop()", async () => {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		const meter = await startMeter(adapter, EXTERNAL);
		meter.checkExternal();
		await meter.stop();
		await settle();
		assert.equal(adapter.timer, undefined);
		assertStates(adapter, { power: null, power_status: "inactive", energy_status: "inactive" });
	});
});

describe("ConsumptionMeter with an external energy counter", () => {
	/**
	 * Creates an adapter with both external data points.
	 *
	 * @param counter First counter reading in Wh
	 * @returns Fake adapter
	 */
	function createAdapter(counter: number): FakeAdapter {
		const adapter = new FakeAdapter();
		adapter.addSource(POWER_ID, "W", 600);
		adapter.addSource(ENERGY_ID, "Wh", counter);
		return adapter;
	}

	it("counts from the first reading and ignores the measured power", async () => {
		const adapter = createAdapter(50_000);
		await startMeter(adapter, COUNTER);
		await pass(adapter, 60);
		assertStates(adapter, { energy: 0, external_counter_reading: 50, energy_source: "external_counter" });
		adapter.set(ENERGY_ID, 50_600);
		await pass(adapter, 0.5);
		assertStates(adapter, { energy: 0.6, external_counter_reading: 50.6, energy_status: "ok" });
	});

	it("includes what the counter measured while the adapter was stopped", async () => {
		const adapter = createAdapter(50_000);
		const first = await startMeter(adapter, COUNTER);
		await first.stop();
		adapter.time += 10 * 60 * MINUTE;
		adapter.set(ENERGY_ID, 54_000);
		await startMeter(adapter, COUNTER);
		assertStates(adapter, { energy: 4, external_counter_reading: 54 });
	});

	it("never counts backwards after a reset and reports it once", async () => {
		const adapter = createAdapter(50_000);
		await startMeter(adapter, COUNTER);
		adapter.time += 60 * MINUTE;
		adapter.set(ENERGY_ID, 51_000);
		await pass(adapter, 0.5);
		adapter.set(ENERGY_ID, 0);
		await pass(adapter, 5);
		assertStates(adapter, { energy: 1, external_counter_reading: 0 });
		adapter.set(ENERGY_ID, 200);
		await pass(adapter, 0.5);
		assertStates(adapter, { energy: 1.2 });
		assert.equal(adapter.logs.filter(line => line.includes("was reset")).length, 1);
	});

	it("starts over with another counter instead of adding the difference", async () => {
		const adapter = createAdapter(50_000);
		const first = await startMeter(adapter, COUNTER);
		await first.stop();
		const other = "meter.0.other.energy";
		adapter.addSource(other, "kWh", 50.5);
		await startMeter(adapter, { ...COUNTER, energyStateId: other });
		assertStates(adapter, { energy: 0, external_counter_reading: 50.5 });
	});

	it("does not add the counter difference for a time that was calculated from power", async () => {
		const adapter = createAdapter(50_000);
		await (await startMeter(adapter, COUNTER)).stop();
		await (await startMeter(adapter, EXTERNAL)).stop();
		assertStates(adapter, { external_counter_reading: null });
		adapter.time += 60 * MINUTE;
		adapter.set(ENERGY_ID, 50_600);
		await startMeter(adapter, COUNTER);
		assertStates(adapter, { energy: 0, external_counter_reading: 50.6 });
	});

	it("does not replace a failed counter by a calculation", async () => {
		const adapter = createAdapter(50_000);
		await startMeter(adapter, COUNTER);
		adapter.set(ENERGY_ID, 50_000, 0x42);
		await pass(adapter, 60);
		assertStates(adapter, { power: 600, power_status: "ok", energy: 0, energy_status: "unavailable" });
		adapter.set(ENERGY_ID, 50_700);
		await pass(adapter, 0.5);
		assertStates(adapter, { energy: 0.7, energy_status: "ok" });
	});

	it("asks for a unit if the counter has none", async () => {
		const adapter = createAdapter(50_000);
		adapter.addSource(ENERGY_ID, undefined, 50_000);
		await (await startMeter(adapter, COUNTER)).stop();
		assert.ok(adapter.logs.some(line => line.includes("has no unit")));
		await startMeter(adapter, { ...COUNTER, energyUnit: "Wh" });
		assertStates(adapter, { energy_status: "ok", external_counter_reading: 50 });
	});
});
