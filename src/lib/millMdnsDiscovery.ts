/**
 * Discovers Mill devices that advertise the `_mill._tcp.local` DNS-SD service.
 *
 * The TXT record is only used to identify a candidate. Before a device is offered
 * for configuration, its local /status endpoint must confirm the advertised MAC.
 */

import * as http from "node:http";
import { isIP } from "node:net";
import { StringDecoder } from "node:string_decoder";
import Bonjour from "bonjour-service";
import { normalizeMacAddress } from "./millHeaterDevice";
import { isValidDeviceHost } from "./utils";

/**
 * Maximum time to listen for service announcements.
 * Keep the full window open because devices may announce at different times.
 */
export const MILL_MDNS_DISCOVERY_TIMEOUT_MS = 8_000;
/** Start times for fresh Bonjour browsers, relative to the beginning of the scan. */
const MILL_MDNS_QUERY_STARTS_MS = [1_000, 3_000, 7_000] as const;
/** Maximum number of local Mill API identity checks performed concurrently. */
export const MAX_MDNS_VERIFICATIONS = 12;
/** Maximum number of configured Mill devices and discovered candidates. */
export const MAX_MILL_DEVICES = 84;

/** Possible reasons for rejecting an Admin mDNS discovery request. */
export type MillDiscoveryRequestRejection =
	"invalidDiscoveryRequest" | "discoveryCancelled" | "discoveryAlreadyRunning" | "deviceLimitReached";

/**
 * Validates an Admin discovery request before starting the mDNS scan.
 *
 * @param message - Untrusted message payload from Admin.
 * @param isUnloading - Whether the adapter is shutting down.
 * @param isRunning - Whether another discovery request is active.
 * @returns A rejection code, or undefined when the request may proceed.
 */
export function getMillDiscoveryRequestRejection(
	message: unknown,
	isUnloading: boolean,
	isRunning: boolean,
): MillDiscoveryRequestRejection | undefined {
	const payload = typeof message === "object" && message !== null ? (message as Record<string, unknown>) : undefined;
	if (!payload || !Array.isArray(payload.devices)) {
		return "invalidDiscoveryRequest";
	}
	if (isUnloading) {
		return "discoveryCancelled";
	}
	if (isRunning) {
		return "discoveryAlreadyRunning";
	}
	if (payload.devices.length >= MAX_MILL_DEVICES) {
		return "deviceLimitReached";
	}
	return undefined;
}

/**
 * Runs one discovery operation while keeping the Admin status state in sync.
 *
 * @param setStatus - Writes the running state to the adapter.
 * @param action - Performs the discovery operation.
 * @param onResetError - Handles an error while clearing the running state.
 * @returns The result of the discovery operation.
 */
export async function runMillDiscoveryWithStatus<T>(
	setStatus: (running: boolean) => Promise<void>,
	action: () => Promise<T>,
	onResetError: (error: unknown) => void,
): Promise<T> {
	try {
		await setStatus(true);
		return await action();
	} finally {
		try {
			await setStatus(false);
		} catch (error) {
			onResetError(error);
		}
	}
}

const MAX_STATUS_RESPONSE_SIZE = 64 * 1024;

/** Timer functions supplied by the owning adapter or by a test. */
export interface MillDiscoveryTimers<TTimer> {
	/** Schedules a timer using the owning adapter's timer mechanism. */
	schedule(callback: () => void, delayMs: number): TTimer | null | undefined;
	/** Cancels a timer created by the matching schedule function. */
	cancel(timer: TTimer): void;
}

/**
 * Normalizes an adapter host for duplicate checks.
 *
 * The Mill API uses port 80 by default, so an address with an explicit :80
 * suffix must be treated as the same endpoint as the address without a port.
 *
 * @param host - Validated or configured host value.
 * @returns Lowercase host key with the effective port included.
 */
export function normalizeMillHost(host: string): string {
	const normalized = host.trim().toLowerCase();
	if (!isValidDeviceHost(normalized)) {
		return normalized;
	}
	return normalized.includes(":") ? normalized : `${normalized}:80`;
}

/**
 * Extracts valid hosts from the current Admin draft and indexes them by normalized endpoint.
 *
 * The map value preserves the trimmed spelling used in the Admin table for pending-row markers.
 *
 * @param configuredRows - Current Admin device rows, including unsaved edits.
 * @returns Map of normalized host keys to their trimmed Admin-table values.
 */
export function getConfiguredMillDeviceHostMap(configuredRows: unknown): Map<string, string> {
	const result = new Map<string, string>();
	if (!Array.isArray(configuredRows)) {
		return result;
	}

	for (const row of configuredRows) {
		if (!row || typeof row !== "object") {
			continue;
		}

		const host = (row as Record<string, unknown>).host;
		if (typeof host !== "string" || !isValidDeviceHost(host.trim())) {
			continue;
		}

		const trimmedHost = host.trim();
		result.set(normalizeMillHost(trimmedHost), trimmedHost);
	}

	return result;
}

/**
 * Selects MAC trees that are already represented by the current Admin draft.
 *
 * Trees with no ownership metadata are treated conservatively as known while the
 * draft contains devices. An empty draft allows old trees to be rediscovered and reused.
 *
 * @param trees - Existing MAC-based device trees and their stored host ownership.
 * @param configuredHosts - Normalized hosts from the current Admin draft.
 * @returns MAC IDs already assigned to a configured host.
 */
export function getConfiguredMillDeviceMacAddresses(
	trees: readonly { id: string; host: unknown; ownerHost: unknown }[],
	configuredHosts: Iterable<string>,
): Set<string> {
	const configured = new Set(configuredHosts);
	const result = new Set<string>();

	// An empty Admin draft means no MAC tree is currently configured. Existing trees
	// can be reused after the candidate's /status response confirms its MAC address.
	if (configured.size === 0) {
		return result;
	}

	for (const tree of trees) {
		const owners = [tree.host, tree.ownerHost]
			.filter((host): host is string => typeof host === "string" && isValidDeviceHost(host.trim()))
			.map(normalizeMillHost);
		// Trees without ownership metadata cannot be claimed safely by the adapter.
		if (owners.length === 0 || owners.some(host => configured.has(host))) {
			result.add(tree.id.toLowerCase());
		}
	}

	return result;
}

/** A Mill device advertised through DNS-SD. */
export interface DiscoveredMillDevice {
	/** Normalized MAC address reported in the mDNS TXT id. */
	macAddress: string;
	/** Local IPv4 address announced by the service. */
	address: string;
	/** TCP port announced by the service. */
	port: number;
	/** Optional human-readable name from the TXT record. */
	name: string | undefined;
}

/** The identity details confirmed by the Mill /status endpoint. */
export interface VerifiedMillDevice {
	/** Normalized MAC address returned by the Mill API. */
	macAddress: string;
	/** Model name returned by the Mill API. */
	modelName: string;
	/** Optional user-defined name returned by the Mill API. */
	customName: string | undefined;
}

/** Result of verifying and merging mDNS candidates with the current configuration. */
export interface MillDiscoveryMergeResult {
	/** Original rows plus the newly verified devices. */
	devices: unknown[];
	/** Hosts of devices added by this scan. */
	newlyDiscoveredHosts: string[];
	/** Number of candidates that could not be verified. */
	rejectedCandidates: number;
	/** Verification failures grouped by safe, non-address-specific reason. */
	rejectedCandidateReasons: Record<string, number>;
	/** Candidates skipped because their host is already configured. */
	skippedConfiguredHosts: number;
	/** Candidates skipped because their MAC identity is already known. */
	skippedKnownMacs: number;
}

/**
 * Checks whether an IPv4 address is in a private or link-local range.
 *
 * @param address - Address announced by mDNS.
 * @returns Whether the address is suitable for a local Mill API request.
 */
export function isLocalMillAddress(address: string): boolean {
	if (isIP(address) !== 4) {
		return false;
	}

	const octets = address.split(".").map(Number);
	if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) {
		return false;
	}

	const [first, second] = octets;
	return (
		first === 10 ||
		(first === 172 && second >= 16 && second <= 31) ||
		(first === 192 && second === 168) ||
		(first === 169 && second === 254)
	);
}

/**
 * Converts an mDNS service announcement into a Mill device candidate.
 *
 * @param value - Untrusted service announcement.
 * @returns A validated candidate, or undefined if the record is not a usable Mill service.
 */
export function parseMillMdnsService(value: unknown): DiscoveredMillDevice | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}

	const service = value as Record<string, unknown>;
	if (service.type !== "mill" || service.protocol !== "tcp") {
		return undefined;
	}

	const txt =
		typeof service.txt === "object" && service.txt !== null ? (service.txt as Record<string, unknown>) : undefined;
	const id = typeof txt?.id === "string" ? txt.id.trim() : "";
	const macMatch = /^mill_[a-z0-9_]*?([0-9a-f]{12})$/i.exec(id);
	const macAddress = macMatch ? normalizeMacAddress(macMatch[1]) : undefined;
	if (!macAddress) {
		return undefined;
	}

	if (
		typeof service.port !== "number" ||
		!Number.isInteger(service.port) ||
		service.port < 1 ||
		service.port > 65535
	) {
		return undefined;
	}

	const addresses = Array.isArray(service.addresses) ? service.addresses : [];
	const address = addresses.find(
		(item): item is string => typeof item === "string" && isLocalMillAddress(item) && isValidDeviceHost(item),
	);
	if (!address) {
		return undefined;
	}

	const name = typeof txt?.name === "string" && txt.name.trim() ? txt.name.trim().slice(0, 80) : undefined;

	return {
		macAddress,
		address,
		port: service.port,
		name,
	};
}

/**
 * Returns a safe reason why an mDNS announcement cannot be used as a Mill candidate.
 *
 * @param value - Untrusted service announcement.
 * @returns A stable category without including device addresses or identities.
 */
function getMillMdnsServiceRejectionReason(value: unknown): string {
	if (!value || typeof value !== "object") {
		return "invalid service object";
	}
	const service = value as Record<string, unknown>;
	if (service.type !== "mill") {
		return "unexpected service type";
	}
	if (service.protocol !== "tcp") {
		return "unexpected protocol";
	}
	const txt =
		typeof service.txt === "object" && service.txt !== null ? (service.txt as Record<string, unknown>) : undefined;
	const id = typeof txt?.id === "string" ? txt.id.trim() : "";
	if (!/^mill_[a-z0-9_]*?([0-9a-f]{12})$/i.test(id)) {
		return "invalid or missing TXT id";
	}
	if (
		typeof service.port !== "number" ||
		!Number.isInteger(service.port) ||
		service.port < 1 ||
		service.port > 65535
	) {
		return "invalid port";
	}
	const addresses = Array.isArray(service.addresses) ? service.addresses : [];
	if (!addresses.some((item): item is string => typeof item === "string" && isIP(item) === 4)) {
		return "missing IPv4 address";
	}
	if (
		!addresses.some(
			(item): item is string => typeof item === "string" && isLocalMillAddress(item) && isValidDeviceHost(item),
		)
	) {
		return "no usable local IPv4 address";
	}
	return "unknown validation failure";
}

type BonjourInstance = InstanceType<typeof Bonjour>;
type BonjourBrowser = ReturnType<BonjourInstance["find"]>;
type BonjourFactory = (onError: (error: Error) => void) => BonjourInstance;
type MillMdnsAnnouncementEvent = "up" | "srv-update" | "txt-update";

/** One bounded, one-shot search for Mill DNS-SD advertisements. */
export class MillMdnsDiscovery<TTimer> {
	private readonly found = new Map<string, DiscoveredMillDevice>();
	private readonly announcementCounts: Record<"up" | "srv-update" | "txt-update", number> = {
		up: 0,
		"srv-update": 0,
		"txt-update": 0,
	};
	private readonly rejectedAnnouncementCounts: Record<string, number> = {};
	private validAnnouncementCount = 0;
	private invalidAnnouncementCount = 0;
	private duplicateAnnouncementCount = 0;
	private candidateLimitCount = 0;
	private instance: BonjourInstance | undefined;
	private readonly browsers = new Set<BonjourBrowser>();
	private readonly queryTimers = new Set<TTimer>();
	private timer: TTimer | null | undefined;
	private resolveResult: ((devices: DiscoveredMillDevice[]) => void) | undefined;
	private rejectResult: ((error: Error) => void) | undefined;
	private finished = false;
	private scanStarted = false;
	private finishPromise: Promise<void> | undefined;

	/**
	 * @param timers - Timer functions supplied by the owning adapter or by tests.
	 * @param createBonjour - Optional Bonjour factory used by unit tests.
	 * @param debugLog - Optional callback for concise discovery diagnostics.
	 */
	public constructor(
		private readonly timers: MillDiscoveryTimers<TTimer>,
		private readonly createBonjour: BonjourFactory = onError => new Bonjour({}, onError),
		private readonly debugLog?: (message: string) => void,
	) {}

	/**
	 * Starts a bounded Bonjour search for Mill heaters.
	 *
	 * bonjour-service manages the local network interfaces and multicast memberships.
	 * Every repeat uses a fresh browser, while all browsers share one Bonjour instance
	 * and its multicast socket. This allows a later complete announcement to be
	 * processed even if an earlier browser cached an incomplete service record.
	 *
	 * @param timeoutMs - Maximum time to listen for service announcements.
	 * @returns Unique Mill service candidates keyed by their advertised MAC address.
	 */
	public scan(timeoutMs = MILL_MDNS_DISCOVERY_TIMEOUT_MS): Promise<DiscoveredMillDevice[]> {
		if (this.scanStarted || this.finished) {
			return Promise.reject(new Error("This mDNS discovery instance has already been used."));
		}
		if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
			return Promise.reject(new Error("The mDNS discovery timeout must be between 1 and 30000 ms."));
		}

		this.scanStarted = true;
		this.debugLog?.(`mDNS discovery: starting _mill._tcp.local scan (window ${timeoutMs} ms).`);

		return new Promise((resolve, reject) => {
			this.resolveResult = resolve;
			this.rejectResult = reject;

			try {
				this.timer = this.timers.schedule(() => this.finish(), timeoutMs);
				if (this.timer == null) {
					throw new Error("Could not schedule the mDNS discovery timeout.");
				}

				this.instance = this.createBonjour(error => {
					queueMicrotask(() => this.finish(error));
				});

				const collect = (event: MillMdnsAnnouncementEvent, service: unknown): void => {
					this.announcementCounts[event]++;
					const candidate = parseMillMdnsService(service);
					if (!candidate) {
						this.invalidAnnouncementCount++;
						const reason = getMillMdnsServiceRejectionReason(service);
						this.rejectedAnnouncementCounts[reason] = (this.rejectedAnnouncementCounts[reason] ?? 0) + 1;
						return;
					}
					this.validAnnouncementCount++;
					if (this.found.has(candidate.macAddress)) {
						this.duplicateAnnouncementCount++;
						this.found.set(candidate.macAddress, candidate);
						return;
					}
					if (this.found.size >= MAX_MILL_DEVICES) {
						this.candidateLimitCount++;
						return;
					}
					this.found.set(candidate.macAddress, candidate);
				};

				// Start the first browser immediately and use independent browsers for retries.
				this.startBrowser(collect);
				for (const delayMs of MILL_MDNS_QUERY_STARTS_MS) {
					if (delayMs >= timeoutMs) {
						continue;
					}
					const queryTimer = this.timers.schedule(() => {
						if (this.finished) {
							return;
						}
						try {
							this.startBrowser(collect);
						} catch (error) {
							this.finish(error);
						}
					}, delayMs);
					if (queryTimer == null) {
						throw new Error(`Could not schedule the mDNS repeat query at ${delayMs} ms.`);
					}
					this.queryTimers.add(queryTimer);
				}
			} catch (error) {
				this.finish(error);
			}
		});
	}

	/**
	 * Starts a new browser that has its own service cache.
	 *
	 * @param collect - Aggregates announcements from every browser into the scan result.
	 */
	private startBrowser(collect: (event: MillMdnsAnnouncementEvent, service: unknown) => void): void {
		if (this.finished) {
			return;
		}
		if (!this.instance) {
			throw new Error("The Bonjour instance is not available.");
		}

		const browser = this.instance.find({ type: "mill", protocol: "tcp" }, service => collect("up", service));
		this.browsers.add(browser);
		browser.on("srv-update", (service: unknown) => collect("srv-update", service));
		browser.on("txt-update", (service: unknown) => collect("txt-update", service));
	}

	/** Stops an active search and releases the Bonjour browser and UDP socket. */
	public stop(): Promise<void> {
		this.finish();
		return this.finishPromise ?? Promise.resolve();
	}

	/**
	 * Completes the scan exactly once, including on errors or adapter shutdown.
	 *
	 * @param error - Optional error that should reject the scan.
	 */
	private finish(error?: unknown): void {
		if (this.finished) {
			return;
		}
		this.finished = true;

		if (this.timer !== undefined && this.timer !== null) {
			this.timers.cancel(this.timer);
			this.timer = undefined;
		}
		for (const queryTimer of this.queryTimers) {
			this.timers.cancel(queryTimer);
		}
		this.queryTimers.clear();

		this.finishPromise = new Promise<void>(resolveCleanup => {
			const complete = (): void => {
				const resolve = this.resolveResult;
				const reject = this.rejectResult;
				this.resolveResult = undefined;
				this.rejectResult = undefined;

				if (error) {
					reject?.(toDiscoveryError(error));
				} else {
					resolve?.([...this.found.values()]);
				}
				const eventSummary = Object.entries(this.announcementCounts)
					.map(([event, count]) => `${event}=${count}`)
					.join(", ");
				const rejectedSummary = Object.entries(this.rejectedAnnouncementCounts)
					.map(([reason, count]) => `${reason}=${count}`)
					.join(", ");
				this.debugLog?.(
					`mDNS discovery: scan completed with ${this.found.size} unique candidate(s); ` +
						`announcements: ${eventSummary}; valid=${this.validAnnouncementCount}, ` +
						`invalid=${this.invalidAnnouncementCount}, duplicate=${this.duplicateAnnouncementCount}, ` +
						`candidate-limit=${this.candidateLimitCount}` +
						`${rejectedSummary ? `; rejected: ${rejectedSummary}` : ""}.`,
				);
				resolveCleanup();
			};

			for (const browser of this.browsers) {
				try {
					browser.stop();
				} catch {
					// Continue stopping the remaining browsers if one has already stopped.
				}
			}
			this.browsers.clear();

			if (!this.instance) {
				complete();
				return;
			}

			try {
				this.instance.destroy(complete);
			} catch {
				complete();
			}
		});
	}
}

/**
 * Creates the configured host value from an mDNS service announcement.
 *
 * @param candidate - Validated mDNS candidate.
 * @returns Host value accepted by the adapter configuration.
 */
export function getMillDiscoveredHost(candidate: DiscoveredMillDevice): string {
	const host = candidate.port === 80 ? candidate.address : `${candidate.address}:${candidate.port}`;
	if (!isValidDeviceHost(host)) {
		throw new Error("The discovered Mill device address is invalid.");
	}
	return host;
}

/**
 * Converts an unknown thrown value into an Error instance.
 *
 * @param value - Value thrown by a library or callback.
 * @returns A useful Error instance.
 */
function toDiscoveryError(value: unknown): Error {
	if (value instanceof Error) {
		return value;
	}
	return new Error(typeof value === "string" ? value : "Unknown Mill discovery error.");
}

/**
 * Checks the identity of an mDNS candidate against its Mill local API.
 *
 * @param host - Validated IPv4 address, optionally followed by the advertised TCP port.
 * @param expectedMacAddress - MAC address extracted from the mDNS TXT id.
 * @param timeoutMs - Maximum total time allowed for the HTTP request.
 * @param timers - Timer functions supplied by the owning adapter.
 * @param signal - Optional cancellation signal, e.g. when the adapter unloads.
 * @returns Status identity confirmed by the device.
 */
export async function verifyMillApiDevice<TTimer>(
	host: string,
	expectedMacAddress: string,
	timeoutMs: number,
	timers: MillDiscoveryTimers<TTimer>,
	signal?: AbortSignal,
): Promise<VerifiedMillDevice> {
	const expectedMac = normalizeMacAddress(expectedMacAddress);
	if (!expectedMac || !isValidDeviceHost(host)) {
		throw new Error("Invalid Mill device address or mDNS identity.");
	}
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
		throw new Error("The Mill API verification timeout must be between 1 and 60000 ms.");
	}
	if (signal?.aborted) {
		throw new Error("Mill device discovery was cancelled.");
	}

	const url = new URL(`http://${host}/status`);

	return new Promise((resolve, reject) => {
		let settled = false;
		let responseBytes = 0;
		let responseText = "";
		const decoder = new StringDecoder("utf8");

		const request = http.request(url, { method: "GET" });
		let totalTimeout: TTimer | null | undefined;
		const abortRequest = (): void => {
			request.destroy(new Error("Mill device discovery was cancelled."));
		};
		const finish = (error?: Error, result?: VerifiedMillDevice): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (totalTimeout != null) {
				timers.cancel(totalTimeout);
			}
			signal?.removeEventListener("abort", abortRequest);

			if (error) {
				reject(error);
			} else if (result) {
				resolve(result);
			} else {
				reject(new Error("Mill API verification returned no result."));
			}
		};

		// Register the error handler before an already-aborted signal can destroy the request.
		request.on("error", error => finish(error));

		try {
			totalTimeout = timers.schedule(() => {
				request.destroy(new Error("Timeout verifying the Mill device."));
			}, timeoutMs);
			if (totalTimeout == null) {
				throw new Error("Could not schedule the Mill API verification timeout.");
			}
		} catch (error) {
			const scheduleError = toDiscoveryError(error);
			request.destroy(scheduleError);
			finish(scheduleError);
			return;
		}

		if (signal) {
			signal.addEventListener("abort", abortRequest, { once: true });
			if (signal.aborted) {
				abortRequest();
				return;
			}
		}

		request.on("response", response => {
			response.on("error", error => finish(error));
			response.on("close", () => {
				if (!settled && !response.complete) {
					finish(new Error("Mill status response was incomplete."));
				}
			});

			if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
				const statusCode = response.statusCode ?? "unknown";
				response.destroy();
				finish(new Error(`Mill API verification failed with HTTP ${statusCode}.`));
				return;
			}

			response.on("data", chunk => {
				if (settled) {
					return;
				}
				const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				responseBytes += buffer.length;
				if (responseBytes > MAX_STATUS_RESPONSE_SIZE) {
					response.destroy(new Error("Mill status response exceeds the allowed size."));
					return;
				}
				responseText += decoder.write(buffer);
			});

			response.on("end", () => {
				if (settled) {
					return;
				}
				responseText += decoder.end();

				try {
					const parsed: unknown = JSON.parse(responseText);
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
						throw new Error("Mill status response is not a JSON object.");
					}
					const data = parsed as Record<string, unknown>;
					const macAddress =
						typeof data.mac_address === "string" ? normalizeMacAddress(data.mac_address) : undefined;
					const modelName = typeof data.name === "string" ? data.name.trim() : "";

					if (data.status !== "ok" || !macAddress || !modelName) {
						throw new Error("Mill status response does not contain a valid device identity.");
					}
					if (macAddress !== expectedMac) {
						throw new Error("Mill status MAC address does not match the mDNS announcement.");
					}

					const customName =
						typeof data.custom_name === "string" && data.custom_name.trim()
							? data.custom_name.trim().slice(0, 80)
							: undefined;

					finish(undefined, { macAddress, modelName, customName });
				} catch (error) {
					finish(toDiscoveryError(error));
				}
			});
		});

		request.end();
	});
}

/**
 * Converts a failed /status check into a concise diagnostic category without retaining host addresses.
 *
 * @param error - Error returned by the local Mill API verification request.
 * @returns A stable category suitable for aggregated debug logging.
 */
function getVerificationFailureCategory(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const httpStatus = /HTTP (\d+)/.exec(message)?.[1];
	if (httpStatus) {
		return `HTTP ${httpStatus}`;
	}
	if (/timeout/i.test(message)) {
		return "timeout";
	}
	if (/MAC address/i.test(message)) {
		return "MAC mismatch";
	}
	if (/discovered Mill device address is invalid/i.test(message)) {
		return "invalid candidate";
	}
	if (/JSON/i.test(message)) {
		return "invalid JSON response";
	}
	if (/Mill status response/i.test(message)) {
		return "invalid status response";
	}
	if (
		/\b(?:ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EADDRNOTAVAIL)\b/.test(
			message,
		)
	) {
		return "network error";
	}
	return "other verification error";
}

/**
 * Verifies candidates and appends only devices that are not configured already.
 *
 * Requests are sent with a small concurrency limit so a large or malformed DNS-SD
 * response cannot overwhelm the adapter or its local network.
 *
 * @param candidates - Candidates returned by the one-shot mDNS scan.
 * @param configuredRows - Current Admin table rows, including unsaved edits.
 * @param configuredHosts - Normalized hosts extracted from the same Admin draft.
 * @param knownMacAddresses - MAC IDs already owned by configured device instances.
 * @param timeoutMs - Total timeout for each local Mill API request.
 * @param maxDevices - Maximum number of configured devices.
 * @param timers - Timer functions supplied by the owning adapter.
 * @param signal - Optional cancellation signal.
 * @returns Original rows and newly verified devices, plus the pending highlight hosts.
 */
export async function verifyAndMergeMillDevices<TTimer>(
	candidates: readonly DiscoveredMillDevice[],
	configuredRows: unknown,
	configuredHosts: Iterable<string>,
	knownMacAddresses: Iterable<string>,
	timeoutMs: number,
	maxDevices: number,
	timers: MillDiscoveryTimers<TTimer>,
	signal?: AbortSignal,
): Promise<MillDiscoveryMergeResult> {
	const devices = Array.isArray(configuredRows) ? configuredRows.slice() : [];
	const configuredHostKeys = new Set(configuredHosts);

	const knownMacs = new Set(
		Array.from(knownMacAddresses)
			.map(normalizeMacAddress)
			.filter((mac): mac is string => mac !== undefined),
	);
	const newlyDiscoveredHosts: string[] = [];
	const rejectedCandidateReasons: Record<string, number> = {};
	let rejectedCandidates = 0;
	let skippedConfiguredHosts = 0;
	let skippedKnownMacs = 0;
	let nextCandidate = 0;

	const worker = async (): Promise<void> => {
		while (nextCandidate < candidates.length && devices.length < maxDevices && !signal?.aborted) {
			const candidate = candidates[nextCandidate++];

			try {
				const host = getMillDiscoveredHost(candidate);
				const hostKey = normalizeMillHost(host);

				if (configuredHostKeys.has(hostKey)) {
					skippedConfiguredHosts++;
					continue;
				}
				if (knownMacs.has(candidate.macAddress)) {
					skippedKnownMacs++;
					continue;
				}

				const verified = await verifyMillApiDevice(host, candidate.macAddress, timeoutMs, timers, signal);
				if (devices.length >= maxDevices) {
					continue;
				}
				if (configuredHostKeys.has(hostKey)) {
					skippedConfiguredHosts++;
					continue;
				}
				if (knownMacs.has(verified.macAddress)) {
					skippedKnownMacs++;
					continue;
				}

				devices.push({
					userDefinedName: verified.customName || candidate.name || verified.modelName,
					host,
					pollWhenOff: true,
				});
				configuredHostKeys.add(hostKey);
				knownMacs.add(verified.macAddress);
				newlyDiscoveredHosts.push(host);
			} catch (error) {
				rejectedCandidates++;
				const reason = getVerificationFailureCategory(error);
				rejectedCandidateReasons[reason] = (rejectedCandidateReasons[reason] ?? 0) + 1;
			}
		}
	};

	const workerCount = Math.min(MAX_MDNS_VERIFICATIONS, candidates.length, Math.max(0, maxDevices - devices.length));
	await Promise.all(Array.from({ length: workerCount }, () => worker()));

	if (signal?.aborted) {
		throw new Error("Mill device discovery was cancelled.");
	}

	return {
		devices,
		newlyDiscoveredHosts,
		rejectedCandidates,
		rejectedCandidateReasons,
		skippedConfiguredHosts,
		skippedKnownMacs,
	};
}

/**
 * Keeps pending "new device" markers only for rows that still exist.
 *
 * @param configuredRows - Current Admin table rows.
 * @param pendingHosts - Markers from a previous scan in the open Admin dialog.
 * @param addedHosts - Hosts added by the current scan.
 * @returns Unique hosts that should remain highlighted until the configuration is saved.
 */
export function mergePendingDiscoveryHosts(
	configuredRows: readonly unknown[],
	pendingHosts: unknown,
	addedHosts: readonly string[],
): string[] {
	const configuredHosts = getConfiguredMillDeviceHostMap(configuredRows);

	const result: string[] = [];
	const resultHosts = new Set<string>();
	const candidates = [...(Array.isArray(pendingHosts) ? pendingHosts : []), ...addedHosts];

	for (const candidate of candidates) {
		if (typeof candidate !== "string" || !candidate.trim()) {
			continue;
		}
		const hostKey = normalizeMillHost(candidate);
		const configuredHost = configuredHosts.get(hostKey);
		if (configuredHost && !resultHosts.has(hostKey)) {
			result.push(configuredHost);
			resultHosts.add(hostKey);
		}
	}

	return result;
}
