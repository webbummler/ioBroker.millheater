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
