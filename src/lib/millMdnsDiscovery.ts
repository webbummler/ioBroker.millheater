/**
 * Discovers Mill devices that advertise the `_mill._tcp.local` DNS-SD service.
 *
 * The TXT record is only used to identify a candidate. Before a device is offered
 * for configuration, its local /status endpoint must confirm the advertised MAC.
 */

import { isIP } from "node:net";
import Bonjour from "bonjour-service";
import { normalizeMacAddress } from "./millHeaterDevice";
import { isValidDeviceHost, normalizeHost } from "./utils";

/**
 * Maximum time to listen for service announcements.
 * Keep the full window open because devices may announce at different times.
 */
export const MILL_MDNS_DISCOVERY_TIMEOUT_MS = 8_000;
/** Start times for fresh Bonjour browsers, relative to the beginning of the scan. */
const MILL_MDNS_QUERY_STARTS_MS = [1_000, 3_000, 7_000] as const;
/** Maximum number of local Mill API identity checks performed concurrently. */
/** Maximum number of configured Mill devices and discovered candidates. */
export const MAX_MILL_DEVICES = 84;

/** Timer functions supplied by the owning adapter or by a test. */
export interface MillDiscoveryTimers<TTimer> {
	/** Schedules a timer using the owning adapter's timer mechanism. */
	schedule(callback: () => void, delayMs: number): TTimer | null | undefined;
	/** Cancels a timer created by the matching schedule function. */
	cancel(timer: TTimer): void;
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
			.map(host => normalizeHost(host, 80));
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
