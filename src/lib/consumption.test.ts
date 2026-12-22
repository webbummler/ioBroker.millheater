import * as assert from "node:assert/strict";
import {
	advanceMeter,
	checkPower,
	convertEnergy,
	convertPower,
	parseConsumptionConfig,
	PowerIntegrator,
	roundEnergy,
} from "./consumption";

const HOUR = 3_600_000;

/**
 * Compares two energies with a tolerance far below the stored resolution.
 *
 * @param actual Calculated energy
 * @param expected Expected energy
 */
function assertEnergy(actual: number, expected: number): void {
	assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} kWh instead of ${expected} kWh`);
}

describe("parseConsumptionConfig", () => {
	it("uses the Mill device for entries saved before the setting existed", () => {
		assert.deepEqual(parseConsumptionConfig({ host: "heater.local" }), {
			powerSource: "mill",
			powerStateId: "",
			energyStateId: "",
			energyUnit: "auto",
		});
	});

	it("reads and trims the external data points", () => {
		assert.deepEqual(
			parseConsumptionConfig({
				externalPower: true,
				powerStateId: " meter.0.plug.power ",
				energyStateId: "meter.0.plug.energy",
				energyUnit: "Wh",
			}),
			{
				powerSource: "external",
				powerStateId: "meter.0.plug.power",
				energyStateId: "meter.0.plug.energy",
				energyUnit: "Wh",
			},
		);
	});

	it("ignores malformed values", () => {
		assert.deepEqual(
			parseConsumptionConfig({ externalPower: "yes", powerStateId: 5, energyStateId: null, energyUnit: "J" }),
			{ powerSource: "mill", powerStateId: "", energyStateId: "", energyUnit: "auto" },
		);
	});
});

describe("unit conversion", () => {
	it("converts power to watts and assumes watts without a unit", () => {
		assert.equal(convertPower(750, "W"), 750);
		assert.equal(convertPower(0.75, "kW"), 750);
		assert.equal(convertPower(750, undefined), 750);
		assert.equal(convertPower(750, " "), 750);
		assert.equal(convertPower(3, "A"), undefined);
	});

	it("takes the energy unit from the object, unless one is selected", () => {
		assert.equal(convertEnergy(1500, "Wh", "auto"), 1.5);
		assert.equal(convertEnergy(1.5, "kWh", "auto"), 1.5);
		assert.equal(convertEnergy(2, "MWh", "auto"), 2000);
		assert.equal(convertEnergy(1500, "kWh", "Wh"), 1.5);
		assert.equal(convertEnergy(1500, undefined, "Wh"), 1.5);
	});

	it("does not guess a missing or unknown energy unit", () => {
		assert.equal(convertEnergy(1500, undefined, "auto"), undefined);
		assert.equal(convertEnergy(1500, "m³", "auto"), undefined);
	});
});

describe("checkPower", () => {
	it("accepts plausible values and treats sensor noise around zero as zero", () => {
		assert.equal(checkPower(768.4), 768.4);
		assert.equal(checkPower(0), 0);
		assert.equal(checkPower(-0.4), 0);
	});

	it("rejects negative, implausible and non-numeric values", () => {
		for (const value of [-20, 25_000, NaN, Infinity, "750", null, undefined, true]) {
			assert.equal(checkPower(value), undefined, String(value));
		}
	});
});

describe("PowerIntegrator", () => {
	it("averages two neighbouring polled values", () => {
		const integrator = new PowerIntegrator(HOUR);
		assertEnergy(integrator.addPolledValue(0, 0), 0);
		assertEnergy(integrator.addPolledValue(1000, HOUR / 2), 0.25);
		assertEnergy(integrator.addPolledValue(1000, HOUR), 0.5);
	});

	it("holds a value that is reported on change only until it changes", () => {
		const integrator = new PowerIntegrator(HOUR);
		assertEnergy(integrator.addHeldValue(0, 0, 0), 0);
		// 0 W for 45 minutes, 2000 W for the remaining 15 minutes
		assertEnergy(integrator.addHeldValue(2000, 0.75 * HOUR, HOUR), 0.5);
		assertEnergy(integrator.addHeldValue(2000, 0.75 * HOUR, 2 * HOUR), 2);
	});

	it("limits the time of change to the interval that is being added", () => {
		const integrator = new PowerIntegrator(HOUR);
		integrator.addHeldValue(500, 0, HOUR);
		assertEnergy(integrator.addHeldValue(1000, 0, 2 * HOUR), 1);
		assertEnergy(integrator.addHeldValue(2000, 9 * HOUR, 3 * HOUR), 1);
	});

	it("adds nothing across a gap, an interruption or a clock that was set back", () => {
		const integrator = new PowerIntegrator(HOUR);
		integrator.addPolledValue(1000, 0);
		assertEnergy(integrator.addPolledValue(1000, HOUR + 1), 0);
		integrator.interrupt();
		assertEnergy(integrator.addPolledValue(1000, HOUR + 2), 0);
		assertEnergy(integrator.addPolledValue(1000, HOUR), 0);
		assertEnergy(integrator.addPolledValue(1000, 1.5 * HOUR), 0.5);
	});
});

describe("advanceMeter", () => {
	it("only sets the starting point for the first reading", () => {
		assert.deepEqual(advanceMeter(undefined, 1234, 0), {
			added: 0,
			baseline: { value: 1234, ts: 0 },
			event: undefined,
		});
	});

	it("adds the difference between two readings, also after a long pause", () => {
		const step = advanceMeter({ value: 100, ts: 0 }, 112.5, 24 * HOUR);
		assertEnergy(step.added, 12.5);
		assert.deepEqual(step.baseline, { value: 112.5, ts: 24 * HOUR });
		assert.equal(step.event, undefined);
	});

	it("keeps the time of the last change for an unchanged reading", () => {
		const baseline = { value: 100, ts: 5 };
		assert.deepEqual(advanceMeter(baseline, 100, HOUR), { added: 0, baseline, event: undefined });
	});

	it("starts from the new reading after a reset and never counts backwards", () => {
		const step = advanceMeter({ value: 100, ts: 0 }, 3, HOUR);
		assert.deepEqual(step, { added: 0, baseline: { value: 3, ts: HOUR, beforeReset: 100 }, event: "reset" });
		assertEnergy(advanceMeter(step.baseline, 4, 2 * HOUR).added, 1);
	});

	it("does not count a reading twice that only dropped out for a moment", () => {
		const dropped = advanceMeter({ value: 0.8, ts: 0 }, 0, HOUR);
		assert.equal(dropped.event, "reset");
		const back = advanceMeter(dropped.baseline, 0.85, HOUR + 30_000);
		assertEnergy(back.added, 0.05);
		assert.deepEqual(back.baseline, { value: 0.85, ts: HOUR + 30_000 });
	});

	it("counts on normally once the counter runs again after a reset", () => {
		const reset = advanceMeter({ value: 0.8, ts: 0 }, 0, HOUR);
		const running = advanceMeter(reset.baseline, 0.5, 2 * HOUR);
		assertEnergy(running.added, 0.5);
		assertEnergy(advanceMeter(running.baseline, 1, 3 * HOUR).added, 0.5);
	});

	it("ignores a tiny step back without counting the difference twice", () => {
		const back = advanceMeter({ value: 100, ts: 0 }, 99.999, HOUR);
		assert.deepEqual(back, { added: 0, baseline: { value: 100, ts: 0 }, event: undefined });
		assertEnergy(advanceMeter(back.baseline, 100.5, 2 * HOUR).added, 0.5);
	});

	it("does not count a jump no heater can cause, e.g. a replaced meter", () => {
		const step = advanceMeter({ value: 5, ts: 0 }, 500, HOUR);
		assert.deepEqual(step, { added: 0, baseline: { value: 500, ts: HOUR }, event: "jump" });
	});

	it("accepts a coarse meter that jumps by a full kWh", () => {
		assertEnergy(advanceMeter({ value: 41, ts: 0 }, 42, 30_000).added, 1);
	});
});

describe("roundEnergy", () => {
	it("keeps a tenth of a watt-hour", () => {
		assert.equal(roundEnergy(1.234567), 1.2346);
	});
});
