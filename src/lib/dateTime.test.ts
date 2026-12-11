import * as assert from "node:assert/strict";
import { parseLocalDateTime } from "./utils";

describe("parseLocalDateTime", () => {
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

	it("rejects a local time that does not exist when daylight saving time starts", () => {
		assert.equal(parseLocalDateTime("29.03.2026 02:30", "minutes"), undefined);
	});

	it("uses the first occurrence of an ambiguous local time when daylight saving time ends", () => {
		const expected = Math.floor(Date.UTC(2026, 9, 25, 0, 30) / 60_000);
		assert.equal(parseLocalDateTime("25.10.2026 02:30", "minutes"), expected);
	});

	it("rejects invalid calendar dates and malformed local date/time strings", () => {
		for (const value of ["31.02.2026 12:00", "1.02.2026 12:00", "01.02.2026 24:00", "01.02.2026 12:60"]) {
			assert.equal(parseLocalDateTime(value, "minutes"), undefined, `${value} should be rejected.`);
		}
	});
});
