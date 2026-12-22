/** Maximum number of configured Mill devices and discovered candidates. */
export const MAX_MILL_DEVICES = 84;

/** Maximum number of local Mill API identity checks performed concurrently. */
export const MAX_DISCOVERY_VERIFICATIONS = 12;

/** Maximum time spent on one local Mill API identity check. */
export const MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS = 3_000;

/** Maximum time spent collecting local mDNS announcements. */
export const MILL_MDNS_DISCOVERY_TIMEOUT_MS = 8_000;

/** Reserve for event-loop delays, cleanup and delivery of the Admin response. */
export const MILL_DISCOVERY_RESPONSE_RESERVE_MS = 10_000;

/** Maximum number of verification rounds needed for the full candidate limit. */
export const MILL_DISCOVERY_VERIFICATION_BATCH_COUNT = Math.ceil(
	MAX_MILL_DEVICES / MAX_DISCOVERY_VERIFICATIONS,
);

/** Worst-case discovery processing time before the Admin response reserve. */
export const MILL_DISCOVERY_MAX_DURATION_MS =
	MILL_MDNS_DISCOVERY_TIMEOUT_MS +
	MILL_DISCOVERY_VERIFICATION_BATCH_COUNT * MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS;

/** Timeout configured for the Admin sendTo request, including the response reserve. */
export const MILL_DISCOVERY_ADMIN_TIMEOUT_MS =
	MILL_DISCOVERY_MAX_DURATION_MS + MILL_DISCOVERY_RESPONSE_RESERVE_MS;

/** Timer functions supplied by the owning adapter or by a test. */
export interface MillDiscoveryTimers<TTimer> {
	/** Schedules a timer using the owning adapter's timer mechanism. */
	schedule(callback: () => void, delayMs: number): TTimer | null | undefined;
	/** Cancels a timer created by the matching schedule function. */
	cancel(timer: TTimer): void;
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
