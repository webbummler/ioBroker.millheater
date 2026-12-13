/**
 * Discovers Mill devices that advertise the `_mill._tcp.local` DNS-SD service.
 *
 * The TXT record is only used to identify a candidate. Before a device is offered
 * for configuration, its local /status endpoint must confirm the advertised MAC.
 */

import * as http from "node:http";
import { isIP } from "node:net";
import { StringDecoder } from "node:string_decoder";
import Bonjour = require("bonjour-service");
import { normalizeMacAddress } from "./millHeaterDevice";
import { isValidDeviceHost } from "./utils";

export const MILL_MDNS_DISCOVERY_TIMEOUT_MS = 5_000;

const MAX_STATUS_RESPONSE_SIZE = 64 * 1024;

type BonjourInstance = InstanceType<typeof Bonjour>;
type BonjourBrowser = ReturnType<BonjourInstance["find"]>;

/** A Mill device advertised through DNS-SD. */
export interface DiscoveredMillDevice {
	/** Normalized MAC address reported in the mDNS TXT id. */
	macAddress: string;
	/** IPv4 address announced by the service. */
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
		typeof service.txt === "object" && service.txt !== null
			? (service.txt as Record<string, unknown>)
			: undefined;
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
		(item): item is string => typeof item === "string" && isIP(item) === 4 && isValidDeviceHost(item),
	);
	if (!address) {
		return undefined;
	}

	const name = typeof txt?.name === "string" && txt.name.trim() ? txt.name.trim() : undefined;

	return {
		macAddress,
		address,
		port: service.port,
		name,
	};
}

/** One bounded, one-shot search for Mill DNS-SD advertisements. */
export class MillMdnsDiscovery {
	private readonly found = new Map<string, DiscoveredMillDevice>();
	private bonjour: BonjourInstance | undefined;
	private browser: BonjourBrowser | undefined;
	private timer: NodeJS.Timeout | undefined;
	private resolveResult: ((devices: DiscoveredMillDevice[]) => void) | undefined;
	private rejectResult: ((error: Error) => void) | undefined;
	private finished = false;

	/**
	 * Searches for Mill services for a fixed period and then releases the mDNS socket.
	 *
	 * @param timeoutMs - How long to listen for service announcements.
	 * @returns Unique Mill service candidates keyed by their advertised MAC address.
	 */
	public scan(timeoutMs = MILL_MDNS_DISCOVERY_TIMEOUT_MS): Promise<DiscoveredMillDevice[]> {
		if (this.bonjour || this.finished) {
			return Promise.reject(new Error("This mDNS discovery instance has already been used."));
		}
		if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
			return Promise.reject(new Error("The mDNS discovery timeout must be between 1 and 30000 ms."));
		}

		return new Promise((resolve, reject) => {
			this.resolveResult = resolve;
			this.rejectResult = reject;

			try {
				const instance = new Bonjour({}, error => {
					if (error) {
						this.finish(error);
					}
				});
				this.bonjour = instance;
				const browser = instance.find({ type: "mill", protocol: "tcp" });
				this.browser = browser;

				const collect = (service: unknown): void => {
					const candidate = parseMillMdnsService(service);
					if (candidate) {
						this.found.set(candidate.macAddress, candidate);
					}
				};

				browser.on("up", collect);
				browser.on("srv-update", updated => collect(updated));
				browser.on("txt-update", updated => collect(updated));

				this.timer = setTimeout(() => this.finish(), timeoutMs);
			} catch (error) {
				this.finish(error);
			}
		});
	}

	/** Stops an active search and releases its browser and UDP socket. */
	public stop(): void {
		this.finish();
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

		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}

		try {
			this.browser?.stop();
		} catch {
			// Continue with socket cleanup even if the browser has already stopped.
		}
		this.browser = undefined;

		const complete = (): void => {
			this.bonjour = undefined;
			const resolve = this.resolveResult;
			const reject = this.rejectResult;
			this.resolveResult = undefined;
			this.rejectResult = undefined;

			if (error) {
				reject?.(error instanceof Error ? error : new Error(String(error)));
			} else {
				resolve?.([...this.found.values()]);
			}
		};

		if (this.bonjour) {
			try {
				this.bonjour.destroy(complete);
			} catch {
				complete();
			}
		} else {
			complete();
		}
	}
}

/**
 * Checks the identity of an mDNS candidate against its Mill local API.
 *
 * @param host - Validated IPv4 address, optionally followed by the advertised TCP port.
 * @param expectedMacAddress - MAC address extracted from the mDNS TXT id.
 * @param timeoutMs - Maximum time allowed for the HTTP request.
 * @param signal - Optional cancellation signal, e.g. when the adapter unloads.
 * @returns Status identity confirmed by the device.
 */
export async function verifyMillApiDevice(
	host: string,
	expectedMacAddress: string,
	timeoutMs: number,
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
		const abortRequest = (): void => request.destroy(new Error("Mill device discovery was cancelled."));
		const finish = (error?: Error, result?: VerifiedMillDevice): void => {
			if (settled) {
				return;
			}
			settled = true;
			signal?.removeEventListener("abort", abortRequest);

			if (error) {
				reject(error);
			} else if (result) {
				resolve(result);
			} else {
				reject(new Error("Mill API verification returned no result."));
			}
		};

		if (signal) {
			signal.addEventListener("abort", abortRequest, { once: true });
		}

		request.on("response", response => {
			if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
				response.resume();
				finish(new Error(`Mill API verification failed with HTTP ${response.statusCode ?? "unknown"}.`));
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

			response.on("error", error => finish(error));
			response.on("close", () => {
				if (!settled && !response.complete) {
					finish(new Error("Mill status response was incomplete."));
				}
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
							? data.custom_name.trim()
							: undefined;

					finish(undefined, { macAddress, modelName, customName });
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)));
				}
			});
		});

		request.on("error", error => finish(error));
		request.setTimeout(timeoutMs, () => request.destroy(new Error("Timeout verifying the Mill device.")));
		request.end();
	});
}
