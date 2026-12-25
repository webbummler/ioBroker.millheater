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
	it("defaults to Mill power and energy calculated from power", () => {
		assert.deepEqual(parseConsumptionConfig({}), {
			powerSource: "mill",
			powerStateId: "",
			energySource: "power",
			energyStateId: "",
		});
	});

	it("reads independent power and energy sources and trims data point IDs", () => {
		assert.deepEqual(
			parseConsumptionConfig({
				powerSource: "external",
				powerStateId: " meter.0.plug.power ",
				energySource: "external",
				energyStateId: " meter.0.plug.energy ",
			}),
			{
				powerSource: "external",
				powerStateId: "meter.0.plug.power",
				energySource: "external",
				energyStateId: "meter.0.plug.energy",
			},
		);
	});

	it("ignores invalid source values and obsolete configuration fields", () => {
		assert.deepEqual(
			parseConsumptionConfig({
				powerSource: "unknown",
				powerStateId: 5,
				energySource: "counter",
				energyStateId: null,
				externalPower: true,
			}),
			{
				powerSource: "mill",
				powerStateId: "",
				energySource: "power",
				energyStateId: "",
			},
		);
	});
});

describe("unit conversion", () => {
	it("converts power to watts and requires an explicit power unit", () => {
		assert.equal(convertPower(750, "W"), 750);
		assert.equal(convertPower(0.75, "kW"), 750);
		assert.equal(convertPower(750, undefined), undefined);
		assert.equal(convertPower(750, " "), undefined);
		assert.equal(convertPower(3, "A"), undefined);
	});

	it("converts external energy counters to kWh", () => {
		assert.equal(convertEnergy(1500, "Wh"), 1.5);
		assert.equal(convertEnergy(1.5, "kWh"), 1.5);
		assert.equal(convertEnergy(2, "MWh"), 2000);
		assert.equal(convertEnergy(1500, undefined), undefined);
	});
});

describe("checkPower", () => {
	it("keeps valid power values unchanged and clamps small negative noise to zero", () => {
		assert.equal(checkPower(768.4), 768.4);
		assert.equal(checkPower(0), 0);
		assert.equal(checkPower(-0.4), 0);
		assert.equal(checkPower(-1), 0);
	});

	it("rejects negative values beyond the noise range, implausible and non-numeric values", () => {
		for (const value of [-1.01, -20, 25_000, NaN, Infinity, "750", null, undefined, true]) {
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

	it("holds an external value until its change time", () => {
		const integrator = new PowerIntegrator(Number.MAX_SAFE_INTEGER);
		assertEnergy(integrator.addHeldValue(0, 0, 0), 0);
		assertEnergy(integrator.addHeldValue(2000, 0.75 * HOUR, HOUR), 0.5);
		assertEnergy(integrator.addHeldValue(2000, 0.75 * HOUR, 2 * HOUR), 2);
	});

	it("does not bridge an interrupted or implausibly long Mill polling gap", () => {
		const integrator = new PowerIntegrator(HOUR);
		integrator.addPolledValue(1000, 0);
		assertEnergy(integrator.addPolledValue(1000, HOUR + 1), 0);
		integrator.interrupt();
		assertEnergy(integrator.addPolledValue(1000, HOUR + 2), 0);
	});
});

describe("advanceMeter", () => {
	it("uses the first reading as a baseline without adding historical energy", () => {
		assert.deepEqual(advanceMeter(undefined, 1234, 0), {
			added: 0,
			baseline: { value: 1234, ts: 0 },
			event: undefined,
		});
	});

	it("adds the difference between two readings, including after a long pause", () => {
		const step = advanceMeter({ value: 100, ts: 0 }, 112.5, 24 * HOUR);
		assertEnergy(step.added, 12.5);
		assert.deepEqual(step.baseline, { value: 112.5, ts: 24 * HOUR });
		assert.equal(step.event, undefined);
	});

	it("starts from the new reading after a reset and never counts backwards", () => {
		const step = advanceMeter({ value: 100, ts: 0 }, 3, HOUR);
		assert.deepEqual(step, {
			added: 0,
			baseline: { value: 3, ts: HOUR, beforeReset: 100 },
			event: "reset",
		});
		assertEnergy(advanceMeter(step.baseline, 4, 2 * HOUR).added, 1);
	});

	it("does not count an implausible jump after a meter replacement", () => {
		const step = advanceMeter({ value: 5, ts: 0 }, 500, HOUR);
		assert.deepEqual(step, { added: 0, baseline: { value: 500, ts: HOUR }, event: "jump" });
	});
});

describe("roundEnergy", () => {
	it("keeps a tenth of a watt-hour", () => {
		assert.equal(roundEnergy(1.234567), 1.2346);
	});
});
