import * as assert from "node:assert/strict";
import { formatTimestamp, isValidNumber, parseLocalDateTime } from "./utils";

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


describe("local date/time conversion", () => {
	const originalTimezone = process.env.TZ;

	before(() => {
		process.env.TZ = "Europe/Berlin";
	});

	after(() => {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	it("formats Unix timestamps in the host's local German date/time format", () => {
		const utcMilliseconds = Date.UTC(2027, 0, 15, 11, 34);

		assert.equal(formatTimestamp(utcMilliseconds, "milliseconds"), "15.01.2027 12:34");
		assert.equal(formatTimestamp(utcMilliseconds / 1000, "seconds"), "15.01.2027 12:34");
		assert.equal(formatTimestamp(utcMilliseconds / 60000, "minutes"), "15.01.2027 12:34");
		assert.equal(formatTimestamp(Number.NaN, "minutes"), undefined);
	});

	it("parses a local date/time and converts it to Unix timestamp minutes", () => {
		const expected = Date.UTC(2027, 0, 15, 11, 34) / 60000;

		assert.equal(parseLocalDateTime("15.01.2027 12:34", "minutes"), expected);
		assert.equal(formatTimestamp(expected, "minutes"), "15.01.2027 12:34");
	});

	it("rejects invalid dates and local times skipped by the spring DST change", () => {
		assert.equal(parseLocalDateTime("31.02.2027 12:00", "minutes"), undefined);
		assert.equal(parseLocalDateTime("29.02.2027 12:00", "minutes"), undefined);
		assert.equal(parseLocalDateTime("28.03.2027 02:30", "minutes"), undefined);
		assert.equal(parseLocalDateTime("2027-03-28 02:30", "minutes"), undefined);
	});

	it("handles the spring and autumn DST transitions", () => {
		const beforeSpringChange = parseLocalDateTime("28.03.2027 01:30", "minutes");
		const afterSpringChange = parseLocalDateTime("28.03.2027 03:30", "minutes");
		assert.notEqual(beforeSpringChange, undefined);
		assert.notEqual(afterSpringChange, undefined);
		assert.equal(afterSpringChange! - beforeSpringChange!, 60);

		const repeatedAutumnTime = parseLocalDateTime("31.10.2027 02:30", "minutes");
		assert.notEqual(repeatedAutumnTime, undefined);
		assert.equal(formatTimestamp(repeatedAutumnTime!, "minutes"), "31.10.2027 02:30");
	});
});
