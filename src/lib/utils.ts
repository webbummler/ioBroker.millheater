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

/** Regular expression shared with the Admin host validator. */
export const DEVICE_HOST_REGEX =
	/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::(?:[1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5]))?$/;

/**
 * Checks whether a configured device host matches the format accepted by the admin UI.
 *
 * The value must be an IP address or hostname using only letters, digits, dots and hyphens,
 * optionally followed by a TCP port from 1 to 65535. URL schemes, credentials, paths and
 * query strings are rejected.
 *
 * @param value - Untrusted configured host value.
 * @returns Whether the value is a valid device host string.
 */
export function isValidDeviceHost(value: unknown): value is string {
	return typeof value === "string" && DEVICE_HOST_REGEX.test(value);
}

/**
 * Normalizes a host name or address for endpoint comparisons.
 *
 * The value is trimmed and lowercased. When a default TCP port is supplied,
 * it is appended only if the valid host does not already contain an explicit port.
 *
 * @param host - Host name or address to normalize.
 * @param defaultPort - Optional TCP port to use when the host has no explicit port.
 * @returns Normalized host value for case-insensitive endpoint comparisons.
 */
export function normalizeHost(host: string, defaultPort?: number): string {
	const normalized = host.trim().toLowerCase();
	if (!isValidDeviceHost(normalized)) {
		return normalized;
	}
	if (normalized.includes(":") || defaultPort === undefined) {
		return normalized;
	}
	if (!Number.isInteger(defaultPort) || defaultPort < 1 || defaultPort > 65535) {
		return normalized;
	}
	return `${normalized}:${defaultPort}`;
}

/**
 * Normalizes a host only when it is a valid IP address or hostname with an optional port.
 *
 * Surrounding whitespace is ignored for comparison purposes. Invalid values return undefined
 * instead of becoming normalized endpoint keys.
 *
 * @param host - Untrusted stored or configured host value.
 * @param defaultPort - Optional TCP port to use when the host has no explicit port.
 * @returns Normalized host key, or undefined when the value is invalid.
 */
export function normalizeHostIfValid(host: unknown, defaultPort?: number): string | undefined {
	if (typeof host !== "string" || !isValidDeviceHost(host.trim())) {
		return undefined;
	}
	return normalizeHost(host, defaultPort);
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

	const formatter = new Intl.DateTimeFormat("de-DE", {
		day: "2-digit",
		month: "2-digit",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});

	return formatter.format(date).replace(/,\s*/, " ");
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
