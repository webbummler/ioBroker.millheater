import * as assert from "node:assert/strict";
import { DEVICE_STATES } from "./deviceStates";

describe("Consumption state metadata", () => {
	it("defines effective power with the power role and watt unit", () => {
		const state = DEVICE_STATES.find(item => item.id === "consumption.power");
		assert.ok(state);
		assert.equal(state.common.type, "number");
		assert.equal(state.common.role, "value.power");
		assert.equal(state.common.unit, "W");
		assert.equal(state.common.read, true);
		assert.equal(state.common.write, false);
	});

	it("defines maximum external power age as a writable timer setting", () => {
		const state = DEVICE_STATES.find(item => item.id === "consumption.power_max_age");
		assert.ok(state);
		assert.equal(state.common.type, "number");
		assert.equal(state.common.role, "level.setting.timer");
		assert.equal(state.common.read, true);
		assert.equal(state.common.write, true);
		assert.equal(state.common.unit, "min");
		assert.equal(state.common.min, 0);
		assert.equal(state.common.max, 1440);
		assert.equal(state.common.step, 1);
	});

	it("defines the external energy counter baseline as a read-only JSON helper state", () => {
		const state = DEVICE_STATES.find(item => item.id === "consumption.energy_baseline");
		assert.ok(state);
		assert.equal(state.common.type, "string");
		assert.equal(state.common.role, "json");
		assert.equal(state.common.read, true);
		assert.equal(state.common.write, false);
		const description = state.common.desc;
		assert.ok(description && typeof description === "object");
		assert.match(description.en, /Do not edit manually/);
	});

	it("defines total consumed energy with the consumed-energy role and kWh unit", () => {
		const state = DEVICE_STATES.find(item => item.id === "consumption.energy");
		assert.ok(state);
		assert.equal(state.common.type, "number");
		assert.equal(state.common.role, "value.energy.consumed");
		assert.equal(state.common.unit, "kWh");
		assert.equal(state.common.read, true);
		assert.equal(state.common.write, false);
	});

	it("documents when an external power value can remain valid without updates", () => {
		const state = DEVICE_STATES.find(item => item.id === "consumption.power");
		assert.ok(state);
		const description = state.common.desc;
		assert.ok(description && typeof description === "object");
		assert.match(description.en, /without new updates/);
		assert.match(description.de, /ohne neue Aktualisierung/);
	});
});
