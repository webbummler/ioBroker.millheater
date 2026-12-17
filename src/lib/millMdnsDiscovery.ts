/**
 * Discovers Mill devices that advertise the `_mill._tcp.local` DNS-SD service.
 *
 * The TXT record is only used to identify a candidate. Before a device is offered
 * for configuration, its local /status endpoint must confirm the advertised MAC.
 */

import * as os from "node:os";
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
export const MILL_MDNS_DISCOVERY_TIMEOUT_MS = 5_000;
/** Maximum number of local Mill API identity checks performed concurrently. */
export const MAX_MDNS_VERIFICATIONS = 12;
/**
 * Keep at most four batches of concurrent API checks per search.
 * Each verification is capped at three seconds, so candidate checks take at most
 * twelve seconds after the short mDNS discovery window.
 */
export const MAX_MDNS_CANDIDATES = MAX_MDNS_VERIFICATIONS * 4;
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
	const separator = normalized.lastIndexOf(":");
	if (separator > 0) {
		return `${normalized.slice(0, separator)}:${normalized.slice(separator + 1)}`;
	}
	return `${normalized}:80`;
}

/**
 * Selects MAC trees that are already represented by the current Admin draft.
 *
 * Trees with no ownership metadata are treated conservatively as known while the
 * draft contains devices. An empty draft allows old trees to be rediscovered and reused.
 *
 * @param trees - Existing MAC-based device trees and their stored host ownership.
 * @param configuredHosts - Hosts in the saved config and current Admin draft.
 * @returns MAC IDs already assigned to a configured host.
 */
export function getConfiguredMillDeviceMacAddresses(
	trees: readonly { id: string; host: unknown; ownerHost: unknown }[],
	configuredHosts: Iterable<string>,
): Set<string> {
	const configured = new Set(Array.from(configuredHosts).filter(isValidDeviceHost).map(normalizeMillHost));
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

type BonjourInstance = InstanceType<typeof Bonjour>;
type BonjourBrowser = ReturnType<BonjourInstance["find"]>;
type BonjourFactory = (interfaceAddress: string, onError: (error: Error) => void) => BonjourInstance;
type MdnsInterfaceProvider = () => MdnsNetworkInterface[];

/** Minimal DNS packet shape used for safe mDNS diagnostics. */
interface MulticastDnsPacket {
	type?: unknown;
	answers?: unknown;
	authorities?: unknown;
	additionals?: unknown;
}

/** Minimal DNS resource-record shape used for Mill response detection. */
interface MulticastDnsRecord {
	name?: unknown;
	type?: unknown;
}

/** Internal multicast-dns event surface exposed by bonjour-service at runtime. */
interface MulticastDnsEmitter {
	on(event: "warning", listener: (error: Error) => void): this;
	on(event: "ready" | "networkInterface", listener: () => void): this;
	on(event: "packet", listener: (packet: unknown) => void): this;
}

/** Runtime shape of bonjour-service's private server wrapper. */
interface BonjourInstanceInternals {
	server?: {
		mdns?: MulticastDnsEmitter;
	};
}

/** Aggregate socket diagnostics for one network interface. */
interface MdnsInterfaceDiagnostics {
	socketBound: boolean;
	multicastMembershipReady: boolean;
	receivedPackets: number;
	receivedResponses: number;
	millServiceResponses: number;
	warningCount: number;
	warningCodes: Set<string>;
}

/** A usable IPv4 address assigned to a network interface. */
export interface MdnsNetworkInterface {
	/** Operating-system interface name, used for diagnostics only. */
	name: string;
	/** Local IPv4 address passed to multicast-dns. */
	address: string;
}

/**
 * Returns one usable IPv4 address for each non-loopback network interface.
 *
 * mDNS is link-local, so each interface needs its own socket and multicast
 * membership. Link-local IPv4 addresses are excluded, matching the approach
 * used by openHAB and node-dns-sd.
 *
 * @param interfaces - Network interfaces returned by node:os.
 * @returns One eligible IPv4 address per network interface.
 */
export function getMdnsIPv4Interfaces(
	interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): MdnsNetworkInterface[] {
	const result: MdnsNetworkInterface[] = [];
	const usedAddresses = new Set<string>();

	for (const [name, addresses] of Object.entries(interfaces)) {
		const addressInfo = addresses?.find(
			info =>
				String(info.family) === "IPv4" &&
				!info.internal &&
				isIP(info.address) === 4 &&
				!info.address.startsWith("169.254."),
		);
		if (!addressInfo || usedAddresses.has(addressInfo.address)) {
			continue;
		}

		usedAddresses.add(addressInfo.address);
		result.push({ name, address: addressInfo.address });
	}

	return result;
}

/**
 * Returns a non-sensitive error identifier for network-interface diagnostics.
 *
 * @param value - Unknown error value.
 * @returns An error code or class name without an address-bearing message.
 */
function getDiscoveryErrorCode(value: unknown): string {
	if (value && typeof value === "object" && "code" in value && typeof value.code === "string") {
		return value.code;
	}
	return value instanceof Error ? value.name : "unknown error";
}

/**
 * Converts an unknown thrown value into a safe Error instance.
 *
 * @param value - Value thrown by a library or callback.
 * @returns Error with a useful message.
 */
function toDiscoveryError(value: unknown): Error {
	if (value instanceof Error) {
		return value;
	}
	return new Error(typeof value === "string" ? value : "Unknown mDNS discovery error.");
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
 * Formats the relevant fields of an untrusted DNS-SD record for debug logging.
 *
 * @param value - Raw Bonjour service announcement.
 * @returns A bounded, single-line description of the service record.
 */
function getMillMdnsServiceLogDetails(value: unknown): string {
	if (!value || typeof value !== "object") {
		return "service=<not-object>";
	}

	const service = value as Record<string, unknown>;
	const txt =
		typeof service.txt === "object" && service.txt !== null ? (service.txt as Record<string, unknown>) : undefined;
	const addresses = Array.isArray(service.addresses)
		? service.addresses.filter((address): address is string => typeof address === "string").slice(0, 8)
		: [];

	return [
		`name=${JSON.stringify(typeof service.name === "string" ? service.name.slice(0, 80) : undefined)}`,
		`host=${JSON.stringify(typeof service.host === "string" ? service.host.slice(0, 128) : undefined)}`,
		`type=${JSON.stringify(typeof service.type === "string" ? service.type : undefined)}`,
		`protocol=${JSON.stringify(typeof service.protocol === "string" ? service.protocol : undefined)}`,
		`port=${JSON.stringify(typeof service.port === "number" ? service.port : undefined)}`,
		`addresses=${JSON.stringify(addresses)}`,
		`txt.id=${JSON.stringify(typeof txt?.id === "string" ? txt.id.slice(0, 128) : undefined)}`,
		`txt.name=${JSON.stringify(typeof txt?.name === "string" ? txt.name.slice(0, 80) : undefined)}`,
	].join(", ");
}

/**
 * Explains why a raw DNS-SD record cannot be used as a Mill device candidate.
 *
 * @param value - Raw Bonjour service announcement.
 * @returns A stable reason suitable for debug logging.
 */
/**
 * Checks whether a decoded DNS packet contains the Mill service PTR record.
 *
 * @param value - Decoded DNS packet received by multicast-dns.
 * @returns Whether the packet advertises the Mill DNS-SD service type.
 */
function isMillMdnsResponse(value: unknown): boolean {
	if (!value || typeof value !== "object") {
		return false;
	}

	const packet = value as MulticastDnsPacket;
	if (packet.type !== "response") {
		return false;
	}

	const records = [
		...(Array.isArray(packet.answers) ? packet.answers : []),
		...(Array.isArray(packet.authorities) ? packet.authorities : []),
		...(Array.isArray(packet.additionals) ? packet.additionals : []),
	];

	return records.some(record => {
		if (!record || typeof record !== "object") {
			return false;
		}

		const dnsRecord = record as MulticastDnsRecord;
		return (
			dnsRecord.type === "PTR" &&
			typeof dnsRecord.name === "string" &&
			dnsRecord.name.replace(/\\.$/, "").toLowerCase() === "_mill._tcp.local"
		);
	});
}

function getMillMdnsServiceRejectionReason(value: unknown): string {
	if (!value || typeof value !== "object") {
		return "service record is not an object";
	}

	const service = value as Record<string, unknown>;
	if (service.type !== "mill" || service.protocol !== "tcp") {
		return "unexpected service type or protocol";
	}

	const txt =
		typeof service.txt === "object" && service.txt !== null ? (service.txt as Record<string, unknown>) : undefined;
	const id = typeof txt?.id === "string" ? txt.id.trim() : "";
	if (!id) {
		return "missing TXT id";
	}
	const macMatch = /^mill_[a-z0-9_]*?([0-9a-f]{12})$/i.exec(id);
	if (!macMatch || !normalizeMacAddress(macMatch[1])) {
		return "invalid TXT id";
	}

	if (
		typeof service.port !== "number" ||
		!Number.isInteger(service.port) ||
		service.port < 1 ||
		service.port > 65535
	) {
		return "invalid TCP port";
	}

	const addresses = Array.isArray(service.addresses) ? service.addresses : [];
	if (
		!addresses.some(
			(address): address is string =>
				typeof address === "string" && isLocalMillAddress(address) && isValidDeviceHost(address),
		)
	) {
		return "no usable private or link-local IPv4 address";
	}

	return "unknown candidate validation failure";
}

/** One bounded, one-shot search for Mill DNS-SD advertisements across all usable IPv4 interfaces. */
export class MillMdnsDiscovery<TTimer> {
	private readonly found = new Map<string, DiscoveredMillDevice>();
	private readonly resources: { interfaceName: string; instance: BonjourInstance; browser: BonjourBrowser }[] = [];
	private readonly failedInterfaces = new Set<string>();
	private readonly interfaceDiagnostics = new Map<string, MdnsInterfaceDiagnostics>();
	private timer: TTimer | null | undefined;
	private resolveResult: ((devices: DiscoveredMillDevice[]) => void) | undefined;
	private rejectResult: ((error: Error) => void) | undefined;
	private finished = false;
	private scanStarted = false;
	private interfaceCount = 0;
	private finishPromise: Promise<void> | undefined;

	/**
	 * @param timers - Timer functions supplied by the owning adapter or by tests.
	 * @param createBonjour - Factory used to create one DNS-SD client per interface.
	 * @param debugLog - Optional callback for detailed DNS-SD diagnostics.
	 * @param getInterfaces - Returns the IPv4 interfaces to use for this scan.
	 */
	public constructor(
		private readonly timers: MillDiscoveryTimers<TTimer>,
		private readonly createBonjour: BonjourFactory = (interfaceAddress, onError) =>
			// Bind on all local addresses so the socket can receive multicast datagrams.
			// Keep the selected interface for multicast membership and outgoing queries.
			// bonjour-service's ServiceConfig type omits these multicast-dns options.
			new Bonjour(
				{ bind: "0.0.0.0", interface: interfaceAddress } as unknown as ConstructorParameters<typeof Bonjour>[0],
				onError,
			),
		private readonly debugLog?: (message: string) => void,
		private readonly getInterfaces: MdnsInterfaceProvider = getMdnsIPv4Interfaces,
	) {}

	/**
	 * Writes a debug message without allowing a logger callback to interrupt discovery.
	 *
	 * @param message - Diagnostic message to write.
	 */
	private writeDebugLog(message: string): void {
		try {
			this.debugLog?.(message);
		} catch {
			// Diagnostic logging must never affect the discovery process.
		}
	}

	/**
	 * Attaches diagnostics to the underlying multicast-dns emitter.
	 *
	 * Listeners are registered before the browser starts so the initial response
	 * cannot arrive before packet diagnostics are active.
	 *
	 * @param instance - Bonjour instance created for this interface.
	 * @param interfaceName - Interface name used only for diagnostics.
	 */
	private attachSocketDiagnostics(instance: BonjourInstance, interfaceName: string): void {
		const diagnostics: MdnsInterfaceDiagnostics = {
			socketBound: false,
			multicastMembershipReady: false,
			receivedPackets: 0,
			receivedResponses: 0,
			millServiceResponses: 0,
			warningCount: 0,
			warningCodes: new Set<string>(),
		};
		this.interfaceDiagnostics.set(interfaceName, diagnostics);

		// bonjour-service keeps the multicast-dns emitter on its private server object.
		const mdns = (instance as unknown as BonjourInstanceInternals).server?.mdns;
		if (!mdns || typeof mdns.on !== "function") {
			this.writeDebugLog(
				`mDNS discovery: socket diagnostics unavailable on interface "${interfaceName}" (multicast-dns handle not found).`,
			);
			return;
		}

		mdns.on("ready", () => {
			diagnostics.socketBound = true;
			this.writeDebugLog(`mDNS discovery: UDP socket bound on interface "${interfaceName}".`);
		});

		mdns.on("networkInterface", () => {
			diagnostics.multicastMembershipReady = true;
			this.writeDebugLog(`mDNS discovery: multicast membership ready on interface "${interfaceName}".`);
		});

		mdns.on("warning", error => {
			diagnostics.warningCount++;
			const errorCode = getDiscoveryErrorCode(error);
			diagnostics.warningCodes.add(errorCode);
			this.writeDebugLog(`mDNS discovery: multicast warning on interface "${interfaceName}" (${errorCode}).`);
		});

		mdns.on("packet", packet => {
			diagnostics.receivedPackets++;
			if (packet && typeof packet === "object" && (packet as MulticastDnsPacket).type === "response") {
				diagnostics.receivedResponses++;
				if (isMillMdnsResponse(packet)) {
					diagnostics.millServiceResponses++;
				}
			}
		});
	}

	/** Writes one address-free summary of the underlying UDP socket diagnostics. */
	private logSocketDiagnostics(): void {
		for (const [interfaceName, diagnostics] of this.interfaceDiagnostics) {
			const warningCodes = [...diagnostics.warningCodes].sort().join(", ") || "none";
			this.writeDebugLog(
				`mDNS discovery: UDP diagnostics on interface "${interfaceName}": ` +
					`socket bound=${diagnostics.socketBound}, ` +
					`multicast membership ready=${diagnostics.multicastMembershipReady}, ` +
					`received packets=${diagnostics.receivedPackets}, ` +
					`DNS responses=${diagnostics.receivedResponses}, ` +
					`Mill service responses=${diagnostics.millServiceResponses}, ` +
					`warnings=${diagnostics.warningCount} (${warningCodes}).`,
			);
		}
	}

	/**
	 * Starts one Bonjour browser bound to the supplied network interface.
	 *
	 * A failed interface does not prevent discovery from continuing on the others.
	 *
	 * @param networkInterface - Interface and local IPv4 address to use.
	 */
	private startInterface(networkInterface: MdnsNetworkInterface): void {
		let instance: BonjourInstance | undefined;

		try {
			instance = this.createBonjour(networkInterface.address, error => {
				// Defer handling until the instance and its browser have been registered.
				queueMicrotask(() => this.handleInterfaceError(networkInterface.name, error));
			});

			this.attachSocketDiagnostics(instance, networkInterface.name);
			const browser = instance.find({ type: "mill", protocol: "tcp" });
			this.resources.push({ interfaceName: networkInterface.name, instance, browser });
			this.writeDebugLog(`mDNS discovery: browser started on interface "${networkInterface.name}".`);

			const collect = (event: string, service: unknown): void => {
				const details = getMillMdnsServiceLogDetails(service);
				const candidate = parseMillMdnsService(service);
				if (!candidate) {
					const reason = getMillMdnsServiceRejectionReason(service);
					this.writeDebugLog(
						`mDNS discovery: ignored ${event} event on interface "${networkInterface.name}" (${reason}); ${details}.`,
					);
					return;
				}

				const isNewCandidate = !this.found.has(candidate.macAddress);
				if (isNewCandidate && this.found.size >= MAX_MDNS_CANDIDATES) {
					this.writeDebugLog(
						`mDNS discovery: ignored ${event} event on interface "${networkInterface.name}" because the candidate limit was reached.`,
					);
					return;
				}

				this.found.set(candidate.macAddress, candidate);
				this.writeDebugLog(
					`mDNS discovery: ${event} event on interface "${networkInterface.name}" ${isNewCandidate ? "added" : "updated"} a candidate; ${this.found.size} unique candidate(s).`,
				);
			};

			browser.on("up", service => collect("up", service));
			browser.on("srv-update", service => collect("srv-update", service));
			browser.on("txt-update", service => collect("txt-update", service));
			browser.on("down", service => {
				this.writeDebugLog(
					`mDNS discovery: down event on interface "${networkInterface.name}"; ${getMillMdnsServiceLogDetails(service)}.`,
				);
			});
		} catch (error) {
			this.failedInterfaces.add(networkInterface.name);
			this.writeDebugLog(
				`mDNS discovery: could not start on interface "${networkInterface.name}" (${getDiscoveryErrorCode(error)}).`,
			);
			if (instance) {
				try {
					instance.destroy();
				} catch {
					// Continue with the remaining interfaces.
				}
			}
		}
	}

	/**
	 * Records an asynchronous socket error without taking down healthy interfaces.
	 *
	 * @param interfaceName - Name of the interface that reported the error.
	 * @param error - Error reported by the Bonjour instance.
	 */
	private handleInterfaceError(interfaceName: string, error: Error): void {
		if (this.finished || this.failedInterfaces.has(interfaceName)) {
			return;
		}

		this.failedInterfaces.add(interfaceName);
		this.writeDebugLog(
			`mDNS discovery: socket error on interface "${interfaceName}" (${getDiscoveryErrorCode(error)}).`,
		);

		if (this.failedInterfaces.size >= this.interfaceCount) {
			this.finish(new Error("mDNS discovery failed on every available network interface."));
		}
	}

	/**
	 * Starts a bounded mDNS search on each eligible IPv4 interface.
	 *
	 * Each Bonjour instance binds its UDP socket and joins the mDNS multicast
	 * group on exactly one interface. This ensures queries are sent on each
	 * interface instead of relying on the operating system's default route.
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
		this.writeDebugLog(`mDNS discovery: starting _mill._tcp.local scan (window ${timeoutMs} ms).`);

		return new Promise((resolve, reject) => {
			this.resolveResult = resolve;
			this.rejectResult = reject;
			this.timer = this.timers.schedule(() => this.finish(), timeoutMs);

			try {
				const interfaces = this.getInterfaces();
				this.interfaceCount = interfaces.length;
				if (interfaces.length === 0) {
					this.finish(new Error("No usable IPv4 network interfaces are available for mDNS discovery."));
					return;
				}

				this.writeDebugLog(
					`mDNS discovery: using ${interfaces.length} IPv4 interface(s): ${interfaces.map(item => item.name).join(", ")}.`,
				);

				for (const networkInterface of interfaces) {
					this.startInterface(networkInterface);
				}

				if (this.resources.length === 0) {
					this.finish(new Error("Could not start mDNS discovery on any available network interface."));
				}
			} catch (error) {
				this.finish(error);
			}
		});
	}

	/** Stops an active search and releases all browsers and UDP sockets. */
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
		this.logSocketDiagnostics();
		const errorDetails = error ? `; error: ${getDiscoveryErrorCode(error)}` : "";
		this.writeDebugLog(
			`mDNS discovery: scan completed with ${this.found.size} unique candidate(s)${errorDetails}.`,
		);

		if (this.timer !== undefined && this.timer !== null) {
			this.timers.cancel(this.timer);
			this.timer = undefined;
		}

		const resources = this.resources.splice(0);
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
				resolveCleanup();
			};

			if (resources.length === 0) {
				complete();
				return;
			}

			let pendingCleanup = resources.length;
			const resourceClosed = (): void => {
				pendingCleanup--;
				if (pendingCleanup === 0) {
					complete();
				}
			};

			for (const resource of resources) {
				try {
					resource.browser.stop();
				} catch {
					// Continue with socket cleanup even if a browser has already stopped.
				}

				try {
					resource.instance.destroy(resourceClosed);
				} catch {
					resourceClosed();
				}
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
		const totalTimeout = timers.schedule(() => {
			request.destroy(new Error("Timeout verifying the Mill device."));
		}, timeoutMs);
		const abortRequest = (): void => {
			request.destroy(new Error("Mill device discovery was cancelled."));
		};
		const finish = (error?: Error, result?: VerifiedMillDevice): void => {
			if (settled) {
				return;
			}
			settled = true;
			if (totalTimeout !== undefined && totalTimeout !== null) {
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
	knownMacAddresses: Iterable<string>,
	timeoutMs: number,
	maxDevices: number,
	timers: MillDiscoveryTimers<TTimer>,
	signal?: AbortSignal,
): Promise<MillDiscoveryMergeResult> {
	const devices = Array.isArray(configuredRows) ? configuredRows.slice() : [];
	const configuredHosts = new Set<string>();
	for (const row of devices) {
		if (row && typeof row === "object") {
			const host = (row as Record<string, unknown>).host;
			if (typeof host === "string") {
				configuredHosts.add(normalizeMillHost(host));
			}
		}
	}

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
			const host = getMillDiscoveredHost(candidate);
			const hostKey = normalizeMillHost(host);

			if (configuredHosts.has(hostKey)) {
				skippedConfiguredHosts++;
				continue;
			}
			if (knownMacs.has(candidate.macAddress)) {
				skippedKnownMacs++;
				continue;
			}

			try {
				const verified = await verifyMillApiDevice(host, candidate.macAddress, timeoutMs, timers, signal);
				if (devices.length >= maxDevices) {
					continue;
				}
				if (configuredHosts.has(hostKey)) {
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
				configuredHosts.add(hostKey);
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
	const configuredHosts = new Map<string, string>();
	for (const row of configuredRows) {
		if (row && typeof row === "object") {
			const host = (row as Record<string, unknown>).host;
			if (typeof host === "string" && isValidDeviceHost(host.trim())) {
				configuredHosts.set(normalizeMillHost(host), host.trim());
			}
		}
	}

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
