/** Maximum number of configured Mill devices and discovered candidates. */
export const MAX_MILL_DEVICES = 84;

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
