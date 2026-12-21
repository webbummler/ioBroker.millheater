/**
 * Assigns readable, deterministic names to newly discovered Mill devices.
 *
 * Existing configured names are never changed. When a new device's base name
 * collides with an existing name or another device in the same discovery run,
 * the complete normalized MAC address is appended.
 */

/** A newly discovered device's preferred display name and verified identity. */
export interface DiscoveredDeviceName {
	/** Preferred name from the API, DNS-SD record or model. */
	baseName: string;
	/** MAC address verified by the local Mill API. */
	macAddress: string;
}

/**
 * Resolves name collisions for a batch of newly discovered devices.
 *
 * Name comparisons are trimmed and case-insensitive. If a base name is shared
 * by multiple new devices, every device in that group receives its full MAC
 * suffix, so the first device is not left with an ambiguous unsuffixed name.
 *
 * @param existingNames - Names from the current Admin draft; these are never modified.
 * @param discovered - Newly verified devices in this discovery run.
 * @returns One display name per discovered device, in input order.
 */
export function assignDiscoveredDeviceNames(
	existingNames: Iterable<unknown>,
	discovered: readonly DiscoveredDeviceName[],
): string[] {
	const normalizeName = (name: string): string => name.trim().toLowerCase();
	const usedNames = new Set(
		Array.from(existingNames)
			.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
			.map(normalizeName),
	);
	const baseNameCounts = new Map<string, number>();

	for (const device of discovered) {
		const key = normalizeName(device.baseName);
		baseNameCounts.set(key, (baseNameCounts.get(key) ?? 0) + 1);
	}

	return discovered.map(device => {
		const baseName = device.baseName.trim();
		const key = normalizeName(baseName);
		const hasCollision = usedNames.has(key) || (baseNameCounts.get(key) ?? 0) > 1;
		const name = hasCollision ? `${baseName}#${device.macAddress.toLowerCase()}` : baseName;
		usedNames.add(normalizeName(name));
		return name;
	});
}
