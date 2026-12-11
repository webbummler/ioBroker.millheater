/** Options for validating a finite number. */
export interface NumberValidationOptions {
	/** Inclusive lower bound. */
	min?: number;
	/** Inclusive upper bound. */
	max?: number;
	/** Require an integer instead of allowing fractional values. */
	integer?: boolean;
}

/**
 * Checks whether a value is a finite number and optionally applies bounds or an integer constraint.
 *
 * The default accepts both integers and fractional numbers, but rejects NaN and positive or negative
 * Infinity. Bounds are inclusive.
 *
 * @param value - Value to validate.
 * @param options - Optional numeric constraints.
 * @returns Whether the value satisfies all numeric constraints.
 */
export function isValidNumber(value: number, options?: NumberValidationOptions): boolean;
export function isValidNumber(value: unknown, options?: NumberValidationOptions): value is number;
export function isValidNumber(value: unknown, options: NumberValidationOptions = {}): boolean {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return false;
	}
	if (options.integer && !Number.isInteger(value)) {
		return false;
	}
	if (options.min !== undefined && value < options.min) {
		return false;
	}
	if (options.max !== undefined && value > options.max) {
		return false;
	}
	return true;
}


/**
 * Checks whether a configured device host contains only a hostname/IP address and an optional numeric port.
 *
 * The admin UI accepts hostnames and IP addresses only. The optional port is retained for local HTTP test
 * servers that inject their dynamically assigned port into the backend configuration.
 *
 * @param host - Trimmed IP address or hostname, optionally followed by a port.
 * @returns Whether the host is safe to use as an HTTP authority.
 */
export function isValidDeviceHost(host: string): boolean {
	const match = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::(\d{1,5}))?$/.exec(host);
	if (!match) {
		return false;
	}
	if (match[1] !== undefined) {
		const port = Number(match[1]);
		return port >= 1 && port <= 65535;
	}
	return true;
}

/**
 * Sanitizes untrusted data before writing it to the adapter log.
 *
 * Escapes control characters that could otherwise inject or manipulate
 * log entries. Limits the output length to prevent excessive log data.
 *
 * Based on:
 * - OWASP Logging Cheat Sheet:
 *   https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html
 * - CWE-117:
 *   https://cwe.mitre.org/data/definitions/117.html
 *
 * @param value - Untrusted input to sanitize
 * @param maxLength - Maximum output length (default: 500)
 * @returns Sanitized, length-limited string
 */
export function sanitizeLogMessage(value: string, maxLength = 500): string {
	// eslint-disable-next-line no-control-regex -- Intentionally matches control characters to prevent CWE-117 log injection.
	const sanitized = value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, " ");

	const chars = Array.from(sanitized);
	return chars.length > maxLength ? `${chars.slice(0, maxLength).join("")}…` : sanitized;
}

/** Supported Unix timestamp units. */
export type TimestampUnit = "milliseconds" | "seconds" | "minutes";

/** Conversion factors from Unix timestamp units to milliseconds. */
const TIMESTAMP_UNIT_MS: Record<TimestampUnit, number> = {
	milliseconds: 1,
	seconds: 1_000,
	minutes: 60_000,
};

/** Local date/time formatter using the German date format. */
const LOCAL_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("de-DE", {
	day: "2-digit",
	month: "2-digit",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

/**
 * Converts a Unix timestamp into a local date/time string.
 *
 * The timestamp is based on the Unix epoch (01.01.1970 UTC).
 * The local timezone of the Node.js process is applied automatically.
 *
 * @param timestamp - Unix timestamp.
 * @param unit - Unit of the supplied timestamp.
 * @returns Formatted local date/time or undefined for invalid input.
 */
export function formatTimestamp(timestamp: number, unit: TimestampUnit): string | undefined {
	if (!Number.isFinite(timestamp)) {
		return undefined;
	}

	const date = new Date(timestamp * TIMESTAMP_UNIT_MS[unit]);

	if (Number.isNaN(date.getTime())) {
		return undefined;
	}

	return LOCAL_DATE_TIME_FORMATTER.format(date).replace(/,\s*/, " ");
}

/**
 * Converts a local date/time string into a Unix timestamp.
 *
 * Expected input format: DD.MM.YYYY HH:mm.
 * The local timezone of the Node.js process is applied automatically.
 *
 * @param value - Local date/time string.
 * @param unit - Unit of the resulting timestamp.
 * @returns Unix timestamp or undefined for invalid input.
 */
export function parseLocalDateTime(value: string, unit: TimestampUnit): number | undefined {
	const match = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})$/.exec(value);

	if (!match) {
		return undefined;
	}

	const [, dayText, monthText, yearText, hourText, minuteText] = match;

	const day = Number(dayText);
	const month = Number(monthText);
	const year = Number(yearText);
	const hour = Number(hourText);
	const minute = Number(minuteText);

	// Construct the date in the local timezone, avoiding the special
	// handling of years 0-99 in the Date constructor.
	const date = new Date(0);
	date.setFullYear(year, month - 1, day);
	date.setHours(hour, minute, 0, 0);

	// Reject invalid dates and local times that do not exist because of DST.
	if (
		date.getFullYear() !== year ||
		date.getMonth() !== month - 1 ||
		date.getDate() !== day ||
		date.getHours() !== hour ||
		date.getMinutes() !== minute
	) {
		return undefined;
	}

	const timestamp = date.getTime() / TIMESTAMP_UNIT_MS[unit];

	return Number.isSafeInteger(timestamp) ? timestamp : undefined;
}
