import * as assert from "node:assert/strict";
import { assignDiscoveredDeviceNames } from "./millDeviceNaming";

describe("assignDiscoveredDeviceNames", () => {
	it("keeps unique preferred names unchanged", () => {
		assert.deepEqual(
			assignDiscoveredDeviceNames(["Living room"], [{ baseName: "Mill Convection", macAddress: "aabbccddeeff" }]),
			["Mill Convection"],
		);
	});

	it("adds the complete normalized MAC when a name conflicts with the Admin draft", () => {
		assert.deepEqual(
			assignDiscoveredDeviceNames(
				["Mill Convection"],
				[{ baseName: "Mill Convection", macAddress: "AABBCCDDEEFF" }],
			),
			["Mill Convection#aabbccddeeff"],
		);
	});

	it("adds the complete MAC to every newly discovered device with the same base name", () => {
		assert.deepEqual(
			assignDiscoveredDeviceNames(
				[],
				[
					{ baseName: "Mill Convection", macAddress: "aabbccddeeff" },
					{ baseName: "Mill Convection", macAddress: "112233445566" },
				],
			),
			["Mill Convection#aabbccddeeff", "Mill Convection#112233445566"],
		);
	});

	it("compares names without case or surrounding whitespace differences", () => {
		assert.deepEqual(
			assignDiscoveredDeviceNames(
				["  MILL CONVECTION  "],
				[{ baseName: "Mill Convection", macAddress: "aabbccddeeff" }],
			),
			["Mill Convection#aabbccddeeff"],
		);
	});

	it("returns the same names for repeated discovery runs", () => {
		const discovered = [
			{ baseName: "Mill Convection", macAddress: "aabbccddeeff" },
			{ baseName: "Mill Convection", macAddress: "112233445566" },
		];
		const first = assignDiscoveredDeviceNames([], discovered);
		const second = assignDiscoveredDeviceNames([], discovered);

		assert.deepEqual(second, first);
	});
});
