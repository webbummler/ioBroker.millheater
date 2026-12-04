import * as assert from "node:assert/strict";
import {
	buildCard,
	DEFAULT_ON_MODE,
	isThermostatMode,
	MODE_OPTIONS,
	numberLineHtml,
	POWER_TOGGLE,
	toggleTarget,
} from "./deviceManagement";
import { DM_TEXTS } from "./dmTexts";

const LANGUAGES = ["en", "de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk", "zh-cn"];

/**
 * @param write - Whether the state is writable
 * @param extra - Further common properties
 * @returns Minimal state object
 */
function stateObject(write: boolean, extra: Partial<ioBroker.StateCommon> = {}): ioBroker.Object {
	return {
		_id: "",
		type: "state",
		common: { name: "", type: "mixed", role: "state", read: true, write, ...extra },
		native: {},
	};
}

const ALL_OBJECTS: Record<string, ioBroker.Object> = {
	"info.connection": stateObject(false),
	"info.deviceType": stateObject(false),
	"status.operation_key": stateObject(false),
	"control-status.ambient_temperature": stateObject(false),
	"control-status.control_signal": stateObject(false),
	"control-status.current_power": stateObject(false),
	"control-status.open_window_active_now": stateObject(false),
	"control-status.operation_mode": stateObject(true),
	"control-status.set_temperature": stateObject(true, { min: 5, max: 35 }),
};

/** Items of the customInfo panel of a card. */
type Items = Record<string, Record<string, unknown>>;

describe("device manager", () => {
	describe("isThermostatMode", () => {
		it("accepts only the three thermostat modes", () => {
			assert.equal(isThermostatMode("Control individually"), true);
			assert.equal(isThermostatMode("Weekly program"), true);
			assert.equal(isThermostatMode("Independent device"), true);
			assert.equal(isThermostatMode("Off"), false);
			assert.equal(isThermostatMode(""), false);
			assert.equal(isThermostatMode(undefined), false);
			assert.equal(isThermostatMode(1), false);
		});
	});

	describe("toggleTarget", () => {
		it("switches a running device off", () => {
			assert.equal(toggleTarget("Weekly program", undefined), "Off");
			assert.equal(toggleTarget("Control individually", "Weekly program"), "Off");
		});

		it("switches on in the last thermostat mode, never in an unknown mode", () => {
			assert.equal(toggleTarget("Off", "Weekly program"), "Weekly program");
			assert.equal(toggleTarget("Off", "Independent device"), "Independent device");
			assert.equal(toggleTarget("Off", undefined), DEFAULT_ON_MODE);
			assert.equal(toggleTarget("Off", "Something else"), DEFAULT_ON_MODE);
		});

		it("does nothing while the mode is unknown", () => {
			assert.equal(toggleTarget(null, "Weekly program"), undefined);
			assert.equal(toggleTarget("", undefined), undefined);
			assert.equal(toggleTarget(3, undefined), undefined);
		});
	});

	describe("buildCard", () => {
		it("shows only name and disconnected before the device was identified", () => {
			const card = buildCard({
				namespace: "millheater.0",
				deviceId: "host-192.168.1.5",
				fallbackName: "Living room",
				objects: {},
			});
			assert.equal(card.name, "Living room");
			assert.equal(card.status, "disconnected");
			assert.equal(card.customInfo, undefined);
		});

		it("binds status, toggle and controls to the millheater states", () => {
			const card = buildCard({
				namespace: "millheater.0",
				deviceId: "94e686d6100c",
				objectId: "94e686d6100c",
				fallbackName: "Sportzimmer",
				deviceType: "Wi-Fi Socket",
				objects: ALL_OBJECTS,
			});
			const base = "millheater.0.94e686d6100c";
			assert.equal(card.icon, "socket");
			assert.deepEqual(card.model, { stateId: `${base}.info.deviceType` });
			assert.deepEqual(card.status, {
				connection: {
					stateId: `${base}.info.connection`,
					mapping: { true: "connected", false: "disconnected" },
				},
				warning: { stateId: `${base}.status.operation_key` },
			});

			const indicators = card.indicators ?? [];
			const power = indicators.find(i => i.id === "power");
			assert.deepEqual(power?.value, { stateId: `${base}.control-status.operation_mode` });
			assert.equal(power.actionId, POWER_TOGGLE);
			assert.equal(power.levels?.[0].value, "Off");
			const heating = indicators.find(i => i.id === "heating");
			assert.deepEqual(heating?.value, { stateId: `${base}.control-status.control_signal` });
			// the icons carry their colour, so idle levels need their own (grey) icon
			assert.notEqual(heating.levels?.[0].icon, heating.levels?.[1].icon);
			const openWindow = indicators.find(i => i.id === "openWindow");
			assert.equal(openWindow?.levels?.[0].value, "Enabled active now");
			assert.notEqual(openWindow.levels[0].icon, openWindow.levels[1].icon);
			assert.deepEqual(
				(card.actions ?? []).map(a => a.id),
				[POWER_TOGGLE],
			);

			const items = (card.customInfo?.schema as unknown as { items: Items }).items;
			assert.deepEqual(Object.keys(items), [
				"temperature",
				"operationMode",
				"targetTemperature",
				"targetSlider",
				"power",
			]);
			assert.equal(items.operationMode.oid, `${base}.control-status.operation_mode`);
			assert.deepEqual(
				(items.operationMode.options as Array<{ value: string }>).map(o => o.value),
				["Control individually", "Weekly program", "Independent device", "Off"],
			);
			assert.equal(items.targetSlider.oid, `${base}.control-status.set_temperature`);
			assert.equal(items.targetSlider.min, 5);
			assert.equal(items.targetSlider.max, 35);
			// The slider writes the Normal temperature and is only shown in "Control individually".
			assert.equal(items.targetSlider.hidden, "_states.m?.val !== 'Control individually'");
			// "Off" reports 0 as set temperature: the target line hides below 5 °C.
			assert.match(String(items.targetTemperature.hidden), />= 5/);
		});

		it("has no controls for read-only states", () => {
			const objects = {
				...ALL_OBJECTS,
				"control-status.operation_mode": stateObject(false),
				"control-status.set_temperature": stateObject(false),
			};
			const card = buildCard({
				namespace: "millheater.0",
				deviceId: "aabbccddeeff",
				objectId: "aabbccddeeff",
				fallbackName: "",
				objects,
			});
			assert.equal(card.icon, "thermostat");
			assert.deepEqual(card.actions, []);
			const items = (card.customInfo?.schema as unknown as { items: Items }).items;
			assert.equal(items.targetSlider, undefined);
			assert.equal(items.operationMode.readOnly, true);
		});
	});

	describe("texts", () => {
		it("are translated into all admin languages", () => {
			for (const [key, text] of Object.entries(DM_TEXTS)) {
				for (const lang of LANGUAGES) {
					const value = (text as Record<string, string | undefined>)[lang];
					assert.ok(value?.trim(), `${key} is missing in ${lang}`);
				}
			}
			for (const option of MODE_OPTIONS) {
				assert.equal(Object.keys(option.label).length, LANGUAGES.length);
			}
		});

		it("formats numbers with a decimal comma where the language uses one", () => {
			const html = numberLineHtml(DM_TEXTS["Room temperature"], "°C", 1);
			assert.match(html.de, /replace\('\.', ','\)/);
			assert.doesNotMatch(html.en, /replace/);
			assert.match(html.en, /Room temperature/);
		});
	});
});
