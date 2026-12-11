import * as assert from "node:assert/strict";
import { isValidDeviceHost, isValidNumber } from "./utils";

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

describe("isValidDeviceHost", () => {
	it("accepts hostnames, IP addresses and the test server's optional port", () => {
		for (const host of ["heater", "heater.local", "192.0.2.10", "127.0.0.1:12345", "heater:1", "heater:65535"]) {
			assert.equal(isValidDeviceHost(host), true, host);
		}
	});

	it("rejects URL components and malformed or out-of-range ports", () => {
		for (const host of [
			"",
			"http://heater",
			"heater/path",
			"user@heater",
			"heater?query",
			"heater#fragment",
			"heater:abc",
			"heater:0",
			"heater:65536",
			"heater:",
			" heater",
			"heater ",
			".heater",
			"heater.",
			"-heater",
			"heater-",
		]) {
			assert.equal(isValidDeviceHost(host), false, host);
		}
	});
});
