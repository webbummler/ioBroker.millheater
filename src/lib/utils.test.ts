import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	DEVICE_HOST_REGEX,
	isValidDeviceHost,
	isValidNumber,
	normalizeHost,
	normalizeHostIfValid,
} from "./utils";

interface AdminConfig {
	items: {
		devices: {
			items: Array<{ attr: string; validator?: string }>;
		};
	};
}

const adminConfig = JSON.parse(
	fs.readFileSync(path.join(__dirname, "../../admin/jsonConfig.json"), "utf8"),
) as AdminConfig;

describe("isValidNumber", () => {
	it("accepts finite integers and fractional numbers by default", () => {
		assert.equal(isValidNumber(0), true);
		assert.equal(isValidNumber(-12), true);
		assert.equal(isValidNumber(1.25), true);
	});

	it("rejects non-numeric and non-finite values", () => {
		const invalidValues: unknown[] = [NaN, Infinity, -Infinity, "12", null, undefined, {}];
		for (const value of invalidValues) {
			assert.equal(isValidNumber(value), false);
		}
	});

	it("applies inclusive minimum and maximum bounds", () => {
		assert.equal(isValidNumber(5, { min: 5, max: 10 }), true);
		assert.equal(isValidNumber(10, { min: 5, max: 10 }), true);
		assert.equal(isValidNumber(4.99, { min: 5 }), false);
		assert.equal(isValidNumber(10.01, { max: 10 }), false);
	});

	it("can require integer values", () => {
		assert.equal(isValidNumber(5, { integer: true }), true);
		assert.equal(isValidNumber(5.5, { integer: true }), false);
		assert.equal(isValidNumber(5.5, { integer: false }), true);
	});

	it("combines integer and range constraints", () => {
		assert.equal(isValidNumber(4, { integer: true, min: 0, max: 4 }), true);
		assert.equal(isValidNumber(4.5, { integer: true, min: 0, max: 4 }), false);
		assert.equal(isValidNumber(5, { integer: true, min: 0, max: 4 }), false);
	});
});

describe("normalizeHost", () => {
	it("trims and lowercases hosts and appends an optional default port", () => {
		assert.equal(normalizeHost("  HEATER.LOCAL  ", 80), "heater.local:80");
		assert.equal(normalizeHost("HEATER.LOCAL:8080", 80), "heater.local:8080");
		assert.equal(normalizeHost("HEATER.LOCAL:80", 80), "heater.local:80");
		assert.equal(normalizeHost("HEATER.LOCAL"), "heater.local");
	});

	it("does not append a port to invalid hosts or when the default port is invalid", () => {
		assert.equal(normalizeHost("http://HEATER.LOCAL", 80), "http://heater.local");
		assert.equal(normalizeHost("HEATER.LOCAL", 0), "heater.local");
	});
});
describe("normalizeHostIfValid", () => {
	it("normalizes valid hosts for endpoint comparisons, including whitespace and the default port", () => {
		assert.equal(normalizeHostIfValid("  MILL-HEATER.LOCAL  ", 80), "mill-heater.local:80");
		assert.equal(normalizeHostIfValid("MILL-HEATER.LOCAL:80", 80), "mill-heater.local:80");
		assert.equal(normalizeHostIfValid("MILL-HEATER.LOCAL:8080", 80), "mill-heater.local:8080");
	});

	it("does not turn invalid values into endpoint keys", () => {
		for (const value of [
			"http://heater.local",
			"heater.local/path",
			"heater local",
			"heater.local:0",
			"",
			null,
			42,
		]) {
			assert.equal(normalizeHostIfValid(value, 80), undefined, String(value));
		}
	});
});

describe("isValidDeviceHost", () => {
	it("uses exactly the same host expression as the admin validator", () => {
		const hostSetting = adminConfig.items.devices.items.find(item => item.attr === "host");
		assert.equal(hostSetting?.validator, `!!data.host && ${DEVICE_HOST_REGEX.toString()}.test(data.host)`);
	});

	it("accepts IP addresses and hostnames with optional valid ports", () => {
		for (const host of [
			"192.0.2.10",
			"mill-heater.local",
			"heater01",
			"a",
			"localhost",
			"127.0.0.1:1",
			"192.0.2.10:8080",
			"mill-heater.local:65535",
			"heater.local:80",
		]) {
			assert.equal(isValidDeviceHost(host), true, `${host} should be accepted.`);
		}
	});

	it("rejects URL syntax, whitespace and unsupported values", () => {
		for (const host of [
			"",
			" heater.local",
			"heater.local ",
			"heater local",
			"http://heater.local",
			"heater.local/path",
			"heater\\local",
			"user@heater.local",
			"heater.local?target=other",
			"heater.local#fragment",
			"heater.local:abc",
			"heater.local:0",
			"heater.local:65536",
			"heater.local:",
			"heater.local:00080",
			"127.0.0.1:abc",
			null,
			42,
		]) {
			assert.equal(isValidDeviceHost(host), false, `${String(host)} should be rejected.`);
		}
	});
});
