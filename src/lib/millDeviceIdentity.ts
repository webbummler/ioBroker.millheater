import { normalizeHostIfValid } from "./utils";

/**
 * Selects MAC trees that are already represented by the current Admin draft.
 *
 * Trees with no valid ownership metadata are treated conservatively as known while the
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
			.map(host => normalizeHostIfValid(host, 80))
			.filter((host): host is string => host !== undefined);
		// Trees without ownership metadata cannot be claimed safely by the adapter.
		if (owners.length === 0 || owners.some(host => configured.has(host))) {
			result.add(tree.id.toLowerCase());
		}
	}

	return result;
}
