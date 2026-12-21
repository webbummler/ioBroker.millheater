/**
 * Coordinates the Mill device discovery workflow after DNS-SD candidates have been collected.
 *
 * This module verifies candidate identities through the local API and merges confirmed
 * devices into the current Admin draft. It does not own Bonjour transport, adapter states
 * or Admin message responses.
 */

import * as http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { normalizeMacAddress } from "./millHeaterDevice";
import { assignDiscoveredDeviceNames } from "./millDeviceNaming";
import { isValidDeviceHost, normalizeHost } from "./utils";
import {
	MAX_MILL_DEVICES,
	type DiscoveredMillDevice,
	type MillDiscoveryTimers,
} from "./millMdnsDiscovery";

/** Maximum number of local Mill API identity checks performed concurrently. */
export const MAX_DISCOVERY_VERIFICATIONS = 12;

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

/** The identity details confirmed by the Mill /status endpoint. */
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
	const newlyDiscoveredDevices: Array<{ row: Record<string, unknown>; baseName: string; macAddress: string }> = [];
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
				const hostKey = normalizeHost(host, 80);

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

				const baseName = verified.customName || candidate.name || verified.modelName;
				const row = { userDefinedName: baseName, host, pollWhenOff: true };
				devices.push(row);
				newlyDiscoveredDevices.push({ row, baseName, macAddress: verified.macAddress });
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

	const existingNames = Array.isArray(configuredRows)
		? configuredRows.map(row =>
				row && typeof row === "object" ? (row as Record<string, unknown>).userDefinedName : undefined,
			)
		: [];
	const assignedNames = assignDiscoveredDeviceNames(
		existingNames,
		newlyDiscoveredDevices.map(({ baseName, macAddress }) => ({ baseName, macAddress })),
	);
	newlyDiscoveredDevices.forEach(({ row }, index) => {
		row.userDefinedName = assignedNames[index];
	});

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
 * @param configuredHosts - Configured hosts keyed by normalized endpoint.
 * @param pendingHosts - Markers from a previous scan in the open Admin dialog.
 * @param addedHosts - Hosts added by the current scan.
 * @returns Unique hosts that should remain highlighted until the configuration is saved.
 */
export function mergePendingDiscoveryHosts(
	configuredHosts: ReadonlyMap<string, string>,
	pendingHosts: unknown,
	addedHosts: readonly string[],
): string[] {
	const result: string[] = [];
	const resultHosts = new Set<string>();
	const candidates = [...(Array.isArray(pendingHosts) ? pendingHosts : []), ...addedHosts];

	for (const candidate of candidates) {
		if (typeof candidate !== "string" || !candidate.trim()) {
			continue;
		}
		const hostKey = normalizeHost(candidate, 80);
		const configuredHost = configuredHosts.get(hostKey);
		if (configuredHost && !resultHosts.has(hostKey)) {
			result.push(configuredHost);
			resultHosts.add(hostKey);
		}
	}

	return result;
}

