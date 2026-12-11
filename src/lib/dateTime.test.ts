import * as assert from "node:assert/strict";
import { formatTimestamp, parseLocalDateTime } from "./utils";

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

	it("formats local timestamps in all supported Unix time units", () => {
		const utcMilliseconds = Date.UTC(2027, 0, 15, 11, 34);
		const expectedMinutes = utcMilliseconds / 60_000;

		assert.equal(formatTimestamp(utcMilliseconds, "milliseconds"), "15.01.2027 12:34");
		assert.equal(formatTimestamp(utcMilliseconds / 1_000, "seconds"), "15.01.2027 12:34");
		assert.equal(formatTimestamp(expectedMinutes, "minutes"), "15.01.2027 12:34");
		assert.equal(formatTimestamp(Number.NaN, "minutes"), undefined);
	});

	it("parses valid local date/time strings and round-trips formatted timestamps", () => {
		const expectedMinutes = Math.floor(Date.UTC(2027, 0, 15, 11, 34) / 60_000);

		assert.equal(parseLocalDateTime("15.01.2027 12:34", "minutes"), expectedMinutes);
		assert.equal(formatTimestamp(expectedMinutes, "minutes"), "15.01.2027 12:34");
	});

	it("rejects local times that do not exist when daylight saving time starts", () => {
		assert.equal(parseLocalDateTime("29.03.2026 02:30", "minutes"), undefined);
		assert.equal(parseLocalDateTime("28.03.2027 02:30", "minutes"), undefined);
	});

	it("uses the first occurrence of an ambiguous local time when daylight saving time ends", () => {
		const expected = Math.floor(Date.UTC(2026, 9, 25, 0, 30) / 60_000);
		assert.equal(parseLocalDateTime("25.10.2026 02:30", "minutes"), expected);
	});

	it("preserves elapsed time across the daylight-saving transition", () => {
		const beforeSpringChange = parseLocalDateTime("28.03.2027 01:30", "minutes");
		const afterSpringChange = parseLocalDateTime("28.03.2027 03:30", "minutes");

		assert.notEqual(beforeSpringChange, undefined);
		assert.notEqual(afterSpringChange, undefined);
		assert.equal(afterSpringChange! - beforeSpringChange!, 60);
	});

	it("rejects invalid calendar dates and malformed local date/time strings", () => {
		for (const value of [
			"31.02.2026 12:00",
			"29.02.2027 12:00",
			"1.02.2026 12:00",
			"01.02.2026 24:00",
			"01.02.2026 12:60",
			"2027-03-28 02:30",
		]) {
			assert.equal(parseLocalDateTime(value, "minutes"), undefined, `${value} should be rejected.`);
		}
	});
});
