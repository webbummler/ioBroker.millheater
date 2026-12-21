import * as assert from "node:assert/strict";
import { normalizeHost } from "./utils";
import { getConfiguredMillDeviceMacAddresses } from "./millDeviceIdentity";

const getConfiguredHostKeys = (hosts: readonly string[]): Set<string> =>
	new Set(hosts.map(host => normalizeHost(host, 80)));

describe("getConfiguredMillDeviceMacAddresses", () => {
	it("allows historical MAC trees to be rediscovered when the current Admin draft is empty", () => {
		const result = getConfiguredMillDeviceMacAddresses(
			[
				{ id: "aabbccddeeff", host: "", ownerHost: "mill-one.example" },
				{ id: "112233445566", host: "", ownerHost: "" },
			],
			[],
		);

		assert.deepEqual([...result], []);
	});

	it("recognizes ownership through either host field using normalized endpoints", () => {
		const result = getConfiguredMillDeviceMacAddresses(
			[
				{ id: "AABBCCDDEEFF", host: "MILL-ONE.EXAMPLE:80", ownerHost: "mill-retired.example" },
				{ id: "112233445566", host: "", ownerHost: "mill-one.example" },
			],
			getConfiguredHostKeys(["mill-one.example"]),
		);

		assert.deepEqual([...result], ["aabbccddeeff", "112233445566"]);
	});

	it("keeps trees with no valid ownership metadata when configured devices exist", () => {
		const result = getConfiguredMillDeviceMacAddresses(
			[
				{ id: "aabbccddeeff", host: "", ownerHost: "" },
				{ id: "112233445566", host: "not a valid host", ownerHost: undefined },
			],
			getConfiguredHostKeys(["mill-one.example"]),
		);

		assert.deepEqual([...result], ["aabbccddeeff", "112233445566"]);
	});

	it("allows retired trees owned only by hosts outside the current Admin draft to be rediscovered", () => {
		const result = getConfiguredMillDeviceMacAddresses(
			[
				{ id: "aabbccddeeff", host: "", ownerHost: "mill-retired.example" },
				{ id: "112233445566", host: "mill-older.example", ownerHost: "mill-retired.example" },
			],
			getConfiguredHostKeys(["mill-one.example"]),
		);

		assert.deepEqual([...result], []);
	});
});
