import * as assert from "node:assert/strict";
import { getLocalizedDeviceStates } from "./deviceStates";

const SUPPORTED_LANGUAGES = ["en", "de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk", "zh-cn"];

/**
 * Gets the localized enumeration labels for one device state.
 *
 * @param language - The ioBroker system language.
 * @param id - State ID relative to the device.
 * @returns The localized labels for the state's allowed values.
 */
function getStateLabels(language: string, id: string): Record<string, string> {
	const labels = getLocalizedDeviceStates(language).find(candidate => candidate.id === id)?.common.states;
	assert.ok(labels, "Missing enum labels for " + id + " in " + language);
	return labels;
}

describe("getLocalizedDeviceStates", () => {
	it("provides complete localized labels for every consumption enum in all supported languages", () => {
		const expectedKeys = {
			"consumption.power_source": ["mill", "external", "none"],
			"consumption.energy_source": ["power", "external", "none"],
			"consumption.power_status": [
				"ok",
				"waiting",
				"inactive",
				"not_configured",
				"missing",
				"unavailable",
				"invalid",
			],
			"consumption.energy_status": [
				"ok",
				"waiting",
				"inactive",
				"not_configured",
				"missing",
				"unavailable",
				"invalid",
			],
		};

		for (const language of SUPPORTED_LANGUAGES) {
			for (const [id, keys] of Object.entries(expectedKeys)) {
				const labels = getStateLabels(language, id);
				assert.deepEqual(Object.keys(labels).sort(), [...keys].sort(), language + ": " + id);
				assert.ok(
					Object.values(labels).every(label => typeof label === "string" && label.length > 0),
					language + ": " + id + " contains an empty label",
				);
			}
		}
	});

	it("uses the selected system language for status and source labels", () => {
		assert.equal(getStateLabels("de", "consumption.power_status").waiting, "Warte auf einen Wert");
		assert.equal(getStateLabels("de", "consumption.power_source").mill, "Mill-Gerät");
		assert.equal(getStateLabels("de", "consumption.energy_source").power, "Aus Leistung berechnet");
		assert.equal(getStateLabels("es", "consumption.energy_source").external, "Contador de energía externo");
		assert.equal(getStateLabels("zh-cn", "consumption.power_source").external, "外部数据点");
	});

	it("falls back to English for an unsupported system language", () => {
		assert.deepEqual(
			getStateLabels("xx", "consumption.power_status"),
			getStateLabels("en", "consumption.power_status"),
		);
		assert.deepEqual(
			getStateLabels("xx", "consumption.power_source"),
			getStateLabels("en", "consumption.power_source"),
		);
	});

	it("returns independent definitions for different languages", () => {
		const german = getLocalizedDeviceStates("de");
		const english = getLocalizedDeviceStates("en");
		const germanPower = german.find(state => state.id === "consumption.power_source");
		const englishPower = english.find(state => state.id === "consumption.power_source");
		assert.equal(germanPower?.common.states?.mill, "Mill-Gerät");
		assert.equal(englishPower?.common.states?.mill, "Mill device");
	});
});
