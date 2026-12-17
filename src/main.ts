/**
 * ioBroker Mill Heater Adapter
 *
 * One adapter instance can manage multiple Mill devices. Each physical
 * device is represented by its own MillHeaterDevice instance, which owns
 * its API mutex, connection state and polling timers.
 */

import { Mutex } from "async-mutex";
import * as utils from "@iobroker/adapter-core";
import { MillHeaterDevice, type MillHeaterDeviceCallbacks, type MillHeaterDeviceConfig } from "./lib/millHeaterDevice";
import { DEVICE_CHANNELS, DEVICE_STATES } from "./lib/deviceStates";
import { MillDeviceManagement } from "./lib/deviceManagement";
import {
	getConfiguredMillDeviceMacAddresses,
	MillMdnsDiscovery,
	type MillDiscoveryTimers,
	mergePendingDiscoveryHosts,
	normalizeMillHost,
	verifyAndMergeMillDevices,
} from "./lib/millMdnsDiscovery";
import { isValidDeviceHost, sanitizeLogMessage } from "./lib/utils";

// Maximum number of MAC-based device trees and configured devices.
const MAX_DEVICE_TREES = 2 * 42;

interface ConfiguredMillDevice extends MillHeaterDeviceConfig {
	host: string;
}

class Millheater extends utils.Adapter {
	private readonly devices: MillHeaterDevice[] = [];
	private readonly devicesById = new Map<string, MillHeaterDevice>();
	private readonly deviceTreeCleanupMutex = new Mutex();
	// Device manager cards in the admin; registers its own message handler for dm:* commands.
	private readonly deviceManagement: MillDeviceManagement;

	private isUnloading = false;
	private configuredDeviceHosts = new Set<string>();
	private mdnsDiscovery: MillMdnsDiscovery<NonNullable<ReturnType<Millheater["setTimeout"]>>> | undefined;
	private mdnsAbortController: AbortController | undefined;
	private mdnsDiscoveryRunning = false;

	// Must match the limits in admin/jsonConfig.json
	private readonly apiTimeoutMin = 1;
	private readonly apiTimeoutMax = 60;
	private apiTimeout = 0;

	private pollInterval1 = 0;

	// Must match the limits in admin/jsonConfig.json
	private readonly pollInterval1Max = 3600;

	private pollInterval2 = 0;

	// Must match the limits in admin/jsonConfig.json
	private readonly pollInterval2Max = 86400;

	public constructor(options: Partial<utils.AdapterOptions> = {}) {
		super({
			...options,
			name: "millheater",
			// The controller invokes the ready callback but does not await its promise.
			ready: () => this.onReady(),
		});

		this.on("stateChange", (id, state) => {
			this.onStateChange(id, state);
		});

		this.on("message", obj => {
			void this.onMessage(obj);
		});

		this.on("unload", callback => {
			this.onUnload(callback);
		});

		this.deviceManagement = new MillDeviceManagement(this, () => this.devices);
	}

	/** Adapter startup. */
	private async onReady(): Promise<void> {
		this.log.info("Mill Heater Adapter started.");

		this.apiTimeout = this.config.apiTimeout;
		this.pollInterval1 = this.config.pollInterval1;
		this.pollInterval2 = this.config.pollInterval2;

		if (
			!Number.isInteger(this.apiTimeout) ||
			this.apiTimeout < this.apiTimeoutMin ||
			this.apiTimeout > this.apiTimeoutMax
		) {
			const message = `HTTP timeout must be between ${this.apiTimeoutMin} and ${this.apiTimeoutMax} seconds.`;
			this.log.error(message);
			this.terminate(message, utils.EXIT_CODES.INVALID_ADAPTER_CONFIG);
			return;
		}

		if (
			!Number.isInteger(this.pollInterval1) ||
			this.pollInterval1 < this.apiTimeout + 1 ||
			this.pollInterval1 > this.pollInterval1Max
		) {
			const message = `Fast polling interval must be between ${this.apiTimeout + 1} and ${this.pollInterval1Max} seconds.`;
			this.log.error(message);
			this.terminate(message, utils.EXIT_CODES.INVALID_ADAPTER_CONFIG);
			return;
		}

		if (
			!Number.isInteger(this.pollInterval2) ||
			this.pollInterval2 < this.pollInterval1 + this.apiTimeout ||
			this.pollInterval2 > this.pollInterval2Max
		) {
			const message = `Slow polling interval must be between ${this.pollInterval1 + this.apiTimeout} and ${this.pollInterval2Max} seconds.`;
			this.log.error(message);
			this.terminate(message, utils.EXIT_CODES.INVALID_ADAPTER_CONFIG);
			return;
		}

		const configuredDevices = this.readDeviceConfiguration();
		if (configuredDevices.length > MAX_DEVICE_TREES) {
			const message = `A maximum of ${MAX_DEVICE_TREES} Mill devices can be configured.`;
			this.log.error(message);
			this.terminate(message, utils.EXIT_CODES.INVALID_ADAPTER_CONFIG);
			return;
		}

		this.configuredDeviceHosts = new Set(configuredDevices.map(device => device.host.toLowerCase()));
		if (configuredDevices.length === 0) {
			this.log.info(
				"No Mill devices configured yet. Add one in the Admin instance settings or search for devices.",
			);
		}

		this.log.debug("Startup: creating instance information objects.");
		await this.createInstanceInfoObjects();
		this.log.debug("Startup: instance information objects created.");

		this.log.debug("Startup: setting existing device trees offline.");
		await this.setExistingDeviceTreesOffline();
		this.log.debug("Startup: existing device trees are offline.");
		this.subscribeStates("*");

		this.log.info("Configuration loaded.");
		this.log.info(`HTTP timeout: ${this.apiTimeout}`);
		this.log.info(`Polling interval 1: ${this.pollInterval1} seconds`);
		this.log.info(`Polling interval 2: ${this.pollInterval2} seconds`);
		this.log.info(`${configuredDevices.length} Mill device(s) configured.`);

		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: (device, deviceId, previousDeviceId) =>
				this.onDeviceIdentified(device, deviceId, previousDeviceId),
			createObjects: device => this.createDeviceObjects(device),
			onConnectionChanged: () => this.updateInstanceConnectionState(),
		};

		for (const config of configuredDevices) {
			this.devices.push(
				new MillHeaterDevice(this, config, callbacks, this.apiTimeout, this.pollInterval1, this.pollInterval2),
			);
		}

		// Start all devices independently. A failed or slow device must not
		// prevent the other configured devices from initializing.
		await Promise.all(
			this.devices.map(async device => {
				try {
					await device.start();
				} catch (error) {
					this.log.error(
						`Failed to start Mill device ${device.userDefinedName} (${device.configuredHost}): ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}),
		);
	}

	/** Read and validate the configured device table. */
	private readDeviceConfiguration(): ConfiguredMillDevice[] {
		const configured = this.config.devices;
		const result: ConfiguredMillDevice[] = [];
		const configuredHosts = new Set<string>();

		if (Array.isArray(configured)) {
			for (let index = 0; index < configured.length; index++) {
				const entry: unknown = configured[index];
				if (!entry || typeof entry !== "object") {
					this.log.warn(`Ignoring invalid Mill device entry at position ${index + 1}.`);
					continue;
				}

				const candidate = entry as Record<string, unknown>;
				const host = typeof candidate.host === "string" ? candidate.host : "";
				if (!isValidDeviceHost(host)) {
					this.log.warn(`Ignoring Mill device entry ${index + 1}: invalid IP address, hostname or port.`);
					continue;
				}

				const hostKey = host.toLowerCase();
				if (configuredHosts.has(hostKey)) {
					this.log.warn(`Ignoring duplicate Mill device host: ${host}.`);
					continue;
				}
				configuredHosts.add(hostKey);

				// Keep existing adapter configurations working after the config field was renamed.
				let userDefinedName = "";
				if (typeof candidate.userDefinedName === "string") {
					userDefinedName = candidate.userDefinedName.trim();
				} else if (typeof candidate.name === "string") {
					userDefinedName = candidate.name.trim();
				}

				result.push({
					userDefinedName,
					host,
					pollWhenOff: candidate.pollWhenOff !== false,
				});
			}
		}

		return result;
	}

	/** Create the adapter-level information channel and aggregate connection state. */
	private async createInstanceInfoObjects(): Promise<void> {
		this.log.debug("Startup: ensuring the info channel exists.");
		await this.setObjectNotExists("info", {
			type: "channel",
			common: { name: "Information" },
			native: {},
		});
		this.log.debug("Startup: info channel is ready.");

		this.log.debug("Startup: ensuring info.connection exists.");
		await this.setObjectNotExists("info.connection", {
			type: "state",
			common: {
				name: {
					en: "Devices connected",
					de: "Geräte verbunden",
					ru: "Приборы подключены",
					pt: "Dispositivos conectados",
					nl: "Apparaten verbonden",
					fr: "Appareils connectés",
					it: "Dispositivi connessi",
					es: "Dispositivos conectados",
					pl: "Urządzenia połączone",
					uk: "Пристрої підключені",
					"zh-cn": "设备已连接",
				},
				type: "boolean",
				role: "indicator.connected",
				read: true,
				write: false,
			},
			native: {},
		});
		this.log.debug("Startup: info.connection is ready.");

		this.log.debug("Startup: ensuring info.discoveryRunning exists.");
		await this.setObjectNotExists("info.discoveryRunning", {
			type: "state",
			common: {
				name: {
					en: "Device discovery running",
					de: "Gerätesuche läuft",
				},
				type: "boolean",
				role: "indicator.working",
				read: true,
				write: false,
			},
			native: {},
		});
		this.log.debug("Startup: info.discoveryRunning is ready.");

		// Reset an interrupted discovery after an adapter restart.
		this.log.debug("Startup: resetting info.discoveryRunning.");
		await this.setState("info.discoveryRunning", false, true);
		this.log.debug("Startup: info.discoveryRunning reset completed.");

		// Use setState because startup must wait until the initial offline state has been written.
		// setStateChanged does not return a Promise that can be awaited.
		this.log.debug("Startup: setting adapter info.connection to false.");
		await this.setState("info.connection", false, true);
		this.log.debug("Startup: adapter info.connection initialized.");
	}

	/**
	 * Updates the official unreachable state and derives the legacy reachable state from it.
	 *
	 * Historical trees that predate info.unreachable keep only their existing compatibility state.
	 *
	 * @param deviceId - MAC-based device ID.
	 * @param unreachable - Whether the device is unreachable.
	 */
	private async setDeviceUnreachable(deviceId: string, unreachable: boolean): Promise<void> {
		const unreachableId = `${deviceId}.info.unreachable`;
		const unreachableObject = await this.getObjectAsync(unreachableId);

		if (unreachableObject) {
			await this.setState(unreachableId, unreachable, true);
		}

		// For current trees, the legacy state is derived from info.unreachable.
		// Historical trees without that state retain only the legacy compatibility value until normal setup recreates them.
		await this.setState(`${deviceId}.info.connection`, !unreachable, true);
	}

	/**
	 * Creates the device object tree and its state metadata.
	 *
	 * @param device - The Mill heater device whose objects are created.
	 */
	private async createDeviceObjects(device: MillHeaterDevice): Promise<void> {
		const deviceId = device.id;
		if (!deviceId) {
			throw new Error("Cannot create device objects before the MAC address has been registered.");
		}

		this.log.debug(
			`Creating device objects for ${deviceId} (${device.configuredHost}): waiting for device-tree lock.`,
		);
		await this.deviceTreeCleanupMutex.runExclusive(async () => {
			this.log.debug(`Creating device objects for ${deviceId}: device-tree lock acquired.`);
			const normalizedDeviceId = deviceId.toLowerCase();
			const normalizedHost = device.configuredHost.trim().toLowerCase();

			this.log.debug(`Creating device objects for ${deviceId}: reading existing device-tree IDs.`);
			const deviceIds = await this.getDeviceTreeRows();
			this.log.debug(
				`Creating device objects for ${deviceId}: found ${deviceIds.length} existing device tree(s).`,
			);

			// Retire an older MAC tree still associated with this host.
			// This also handles MAC changes detected immediately after an adapter restart.
			for (const existingDeviceId of deviceIds) {
				if (existingDeviceId === normalizedDeviceId) {
					this.log.debug(`Creating device objects for ${deviceId}: skipping its existing device tree.`);
					continue;
				}
				if (this.devicesById.has(existingDeviceId)) {
					this.log.debug(
						`Creating device objects for ${deviceId}: skipping active device tree ${existingDeviceId}.`,
					);
					continue;
				}

				this.log.debug(
					`Creating device objects for ${deviceId}: reading possible previous device tree ${existingDeviceId}.`,
				);
				const existingObject = await this.getObjectAsync(existingDeviceId);
				this.log.debug(
					`Creating device objects for ${deviceId}: previous device tree ${existingDeviceId} ${existingObject ? "found" : "not found"}.`,
				);
				if (!existingObject) {
					continue;
				}

				const native = existingObject.native as Record<string, unknown>;
				const existingHost = typeof native.host === "string" ? native.host.trim().toLowerCase() : "";

				if (existingHost !== normalizedHost) {
					this.log.debug(
						`Creating device objects for ${deviceId}: previous tree ${existingDeviceId} belongs to another host.`,
					);
					continue;
				}

				this.log.debug(
					`Creating device objects for ${deviceId}: setting previous tree ${existingDeviceId} offline.`,
				);
				await this.setDeviceUnreachable(existingDeviceId, true);
				this.log.debug(
					`Creating device objects for ${deviceId}: previous tree ${existingDeviceId} is offline.`,
				);

				this.log.debug(`Creating device objects for ${deviceId}: retiring previous tree ${existingDeviceId}.`);
				await this.extendObject(existingDeviceId, {
					native: {
						host: "",
						ownerHost: normalizedHost,
						retiredAt: Date.now(),
					},
				});
				this.log.debug(`Retired previous Mill device tree ${existingDeviceId} after MAC change.`);
			}

			// Only a genuinely new MAC-based device tree requires another slot.
			if (!deviceIds.includes(normalizedDeviceId)) {
				this.log.debug(`Creating device objects for ${deviceId}: cleaning up an old tree if required.`);
				await this.cleanupDeviceTreesLocked(deviceIds, 1, normalizedHost);
				this.log.debug(`Creating device objects for ${deviceId}: historical tree cleanup completed.`);

				this.log.debug(`Creating device objects for ${deviceId}: refreshing device-tree IDs.`);
				const remainingDeviceIds = await this.getDeviceTreeRows();
				this.log.debug(
					`Creating device objects for ${deviceId}: ${remainingDeviceIds.length} device tree(s) remain.`,
				);
				if (remainingDeviceIds.length >= MAX_DEVICE_TREES) {
					throw new Error(
						`Cannot create device tree for ${deviceId}: the limit of ${MAX_DEVICE_TREES} device trees has been reached and no historical tree can safely be removed.`,
					);
				}
			}

			this.log.debug(`Creating device objects for ${deviceId}: ensuring device root object exists.`);
			await this.setObjectNotExists(deviceId, {
				type: "device",
				common: {
					name: device.userDefinedName,
					statusStates: {
						offlineId: "info.unreachable",
					},
				},
				native: {
					host: device.configuredHost,
					ownerHost: normalizedHost,
					retiredAt: 0,
				},
			});
			this.log.debug(`Creating device objects for ${deviceId}: device root object exists.`);

			// Also reactivate an existing tree when its MAC address returns.
			// Read the existing device object to validate it and check for the deprecated onlineId.
			this.log.debug(`Creating device objects for ${deviceId}: reading device root object.`);
			const existingDeviceObject = await this.getObjectAsync(deviceId);
			this.log.debug(
				`Creating device objects for ${deviceId}: device root object ${existingDeviceObject ? "read" : "not found"}.`,
			);

			if (!existingDeviceObject || existingDeviceObject.type !== "device") {
				throw new Error(`Device object ${deviceId} is missing or is not a device during initialization.`);
			}

			const statusStates = existingDeviceObject.common.statusStates as Record<string, unknown> | undefined;

			if (statusStates && Object.prototype.hasOwnProperty.call(statusStates, "onlineId")) {
				// Migration: remove the deprecated onlineId while preserving other statusStates entries.
				// extendObject deep-merges objects and cannot delete individual keys.
				const remainingStatusStates: Record<string, unknown> = { ...statusStates };
				delete remainingStatusStates.onlineId;

				// A complete object update is only necessary while the deprecated key still exists.
				this.log.debug(`Creating device objects for ${deviceId}: removing deprecated statusStates.onlineId.`);
				await this.setObject(deviceId, {
					...existingDeviceObject,
					common: {
						...existingDeviceObject.common,
						name: device.userDefinedName,
						statusStates: {
							...remainingStatusStates,
							offlineId: "info.unreachable",
						},
					},
					native: {
						...(existingDeviceObject.native as Record<string, unknown>),
						host: device.configuredHost,
						ownerHost: normalizedHost,
						retiredAt: 0,
					},
				});
				this.log.debug(`Creating device objects for ${deviceId}: deprecated statusStates.onlineId removed.`);
			} else {
				// Normal case: update only the properties managed by this adapter.
				// Other common, statusStates and native properties remain untouched.
				this.log.debug(`Creating device objects for ${deviceId}: updating managed device metadata.`);
				await this.extendObject(deviceId, {
					common: {
						name: device.userDefinedName,
						statusStates: {
							offlineId: "info.unreachable",
						},
					},
					native: {
						host: device.configuredHost,
						ownerHost: normalizedHost,
						retiredAt: 0,
					},
				});
				this.log.debug(`Creating device objects for ${deviceId}: managed device metadata updated.`);
			}

			this.log.debug(`Creating device objects for ${deviceId}: device metadata updated.`);

			const isNewDeviceTree = !deviceIds.includes(normalizedDeviceId);

			for (const [id, name] of DEVICE_CHANNELS) {
				if (!device.isChannelSupported(id)) {
					continue;
				}

				if (isNewDeviceTree) {
					this.log.debug(`Creating device objects for ${deviceId}: creating channel ${id}.`);
				}
				await this.setObjectNotExists(`${deviceId}.${id}`, {
					type: "channel",
					common: { name },
					native: {},
				});
				if (isNewDeviceTree) {
					this.log.debug(`Creating device objects for ${deviceId}: channel ${id} created.`);
				}
			}

			for (const state of DEVICE_STATES) {
				if (!device.isStateSupported(state.id)) {
					continue;
				}

				if (isNewDeviceTree) {
					this.log.debug(`Creating device objects for ${deviceId}: creating state ${state.id}.`);
				}
				await this.setObjectNotExists(`${deviceId}.${state.id}`, {
					type: "state",
					common: state.common,
					native: {},
				});
				if (isNewDeviceTree) {
					this.log.debug(`Creating device objects for ${deviceId}: state ${state.id} created.`);
				}
			}

			this.log.debug(`Creating device objects for ${deviceId}: channels and states created.`);

			// A new MAC starts unreachable until its status has been successfully processed.
			this.log.debug(
				`Creating device objects for ${deviceId}: setting device offline until status is processed.`,
			);
			await this.setDeviceUnreachable(deviceId, true);
			this.log.debug(`Creating device objects for ${deviceId}: device set offline.`);
			this.log.debug(`Creating device objects for ${deviceId}: initialization completed.`);
		});
	}

	/**
	 * Remove the oldest eligible historical device trees if the configured limit would be exceeded.
	 *
	 * Without an owner host, only trees belonging to hosts that are no longer configured are eligible.
	 * With an owner host, only historical trees belonging to that configured host are eligible.
	 *
	 * Must be called while holding deviceTreeCleanupMutex.
	 *
	 * @param deviceIds - Existing MAC-based device IDs.
	 * @param additionalTrees - Number of additional trees that need capacity.
	 * @param ownerHost - Optional configured host whose own history may be cleaned up.
	 * @returns Number of deleted device trees.
	 */
	private async cleanupDeviceTreesLocked(
		deviceIds: string[],
		additionalTrees = 0,
		ownerHost?: string,
	): Promise<number> {
		const excess = deviceIds.length + additionalTrees - MAX_DEVICE_TREES;
		if (excess <= 0) {
			return 0;
		}

		const normalizedOwnerHost = ownerHost?.trim().toLowerCase() || undefined;
		const candidates: Array<{ id: string; retiredAt: number }> = [];

		for (const deviceId of deviceIds) {
			// Never consider a device currently assigned to a running device instance.
			if (this.devicesById.has(deviceId)) {
				continue;
			}

			const object = await this.getObjectAsync(deviceId);
			if (!object) {
				continue;
			}

			const native = typeof object.native === "object" ? (object.native as Record<string, unknown>) : {};

			const retiredAt =
				typeof native.retiredAt === "number" && Number.isFinite(native.retiredAt) ? native.retiredAt : 0;

			const host = typeof native.host === "string" ? native.host.trim().toLowerCase() : "";

			const treeOwnerHost = typeof native.ownerHost === "string" ? native.ownerHost.trim().toLowerCase() : "";

			// Only explicitly retired trees can be deleted.
			if (retiredAt <= 0) {
				continue;
			}

			// Never delete a tree that still has an assigned configured host.
			if (host && this.configuredDeviceHosts.has(host)) {
				continue;
			}

			// Legacy trees without a trustworthy owner cannot be deleted automatically.
			if (!treeOwnerHost) {
				continue;
			}

			if (normalizedOwnerHost) {
				// During a MAC change, only this device's own history is eligible.
				if (treeOwnerHost !== normalizedOwnerHost) {
					continue;
				}
			} else {
				// During startup, only history of removed configurations is eligible.
				if (this.configuredDeviceHosts.has(treeOwnerHost)) {
					continue;
				}
			}

			candidates.push({ id: deviceId, retiredAt });
		}

		// Oldest eligible trees first.
		candidates.sort((a, b) => a.retiredAt - b.retiredAt);

		const toDelete = candidates.slice(0, excess);

		for (const candidate of toDelete) {
			await this.delObjectAsync(candidate.id, { recursive: true });
			this.log.info(`Removed historical Mill device tree ${candidate.id}.`);
		}

		if (toDelete.length < excess) {
			this.log.warn(
				`Device tree limit of ${MAX_DEVICE_TREES} cannot be reached: ${excess - toDelete.length} additional tree(s) could not be removed because no safe historical candidates were available. Active device trees were preserved.`,
			);
		}

		return toDelete.length;
	}

	/** Return all MAC-based device roots belonging to this adapter instance. */
	private async getDeviceTreeRows(): Promise<string[]> {
		const namespacePrefix = `${this.namespace}.`;
		const result = await this.getObjectViewAsync("system", "device", {
			startkey: namespacePrefix,
			endkey: `${namespacePrefix}\u9999`,
		});

		return result.rows
			.map(row => row.id)
			.filter(
				(id): id is string =>
					typeof id === "string" &&
					id.startsWith(namespacePrefix) &&
					/^[0-9a-f]{12}$/i.test(id.slice(namespacePrefix.length)),
			)
			.map(id => id.slice(namespacePrefix.length).toLowerCase());
	}

	/** Set every previously created MAC-based device tree offline at adapter startup. */
	private async setExistingDeviceTreesOffline(): Promise<void> {
		try {
			this.log.debug("Startup: waiting for the device-tree cleanup lock.");
			await this.deviceTreeCleanupMutex.runExclusive(async () => {
				this.log.debug("Startup: device-tree cleanup lock acquired.");
				this.log.debug("Startup: reading existing device-tree IDs.");
				const deviceIds = await this.getDeviceTreeRows();
				this.log.debug(`Startup: found ${deviceIds.length} existing device tree(s).`);
				const offlineWrites: Promise<void>[] = [];

				for (const deviceId of deviceIds) {
					this.log.debug(`Startup: reading existing device object ${deviceId}.`);
					const object = await this.getObjectAsync(deviceId);
					this.log.debug(`Startup: existing device object ${deviceId} ${object ? "found" : "not found"}.`);
					if (object) {
						const native =
							typeof object.native === "object" ? (object.native as Record<string, unknown>) : {};

						const host = typeof native.host === "string" ? native.host.trim().toLowerCase() : "";

						const ownerHost =
							typeof native.ownerHost === "string" ? native.ownerHost.trim().toLowerCase() : "";

						const currentRetiredAt =
							typeof native.retiredAt === "number" && Number.isFinite(native.retiredAt)
								? native.retiredAt
								: 0;

						if (host && this.configuredDeviceHosts.has(host)) {
							// Migrate existing active trees and refresh their ownership.
							if (currentRetiredAt !== 0 || ownerHost !== host) {
								this.log.debug(`Startup: refreshing ownership metadata for ${deviceId}.`);
								await this.extendObject(deviceId, {
									native: {
										ownerHost: host,
										retiredAt: 0,
									},
								});
								this.log.debug(`Startup: ownership metadata updated for ${deviceId}.`);
							}
						} else {
							// Preserve the original owner when retiring a device tree.
							const retainedOwnerHost = ownerHost || host;
							const retiredAt = currentRetiredAt > 0 ? currentRetiredAt : 1;

							if (
								host ||
								currentRetiredAt <= 0 ||
								(retainedOwnerHost && retainedOwnerHost !== ownerHost)
							) {
								this.log.debug(`Startup: retiring unconfigured device tree ${deviceId}.`);
								await this.extendObject(deviceId, {
									native: {
										host: "",
										...(retainedOwnerHost ? { ownerHost: retainedOwnerHost } : {}),
										retiredAt,
									},
								});
								this.log.debug(`Startup: device tree ${deviceId} retired.`);
							}
						}
					}

					// Keep the official unreachable state and its legacy mirror in sync.
					offlineWrites.push(
						(async () => {
							this.log.debug(`Startup: setting existing device ${deviceId} offline.`);
							await this.setDeviceUnreachable(deviceId, true);
							this.log.debug(`Startup: existing device ${deviceId} is offline.`);
						})().catch(error => {
							this.log.warn(
								`Could not set existing Mill device ${deviceId} offline: ${error instanceof Error ? error.message : String(error)}`,
							);
						}),
					);
				}

				this.log.debug(`Startup: waiting for ${offlineWrites.length} device offline update(s).`);
				await Promise.all(offlineWrites);
				this.log.debug("Startup: all existing device offline updates completed.");

				// Remove excess historical trees, but never active or unknown-owner trees.
				this.log.debug("Startup: cleaning up historical device trees.");
				await this.cleanupDeviceTreesLocked(deviceIds);
				this.log.debug("Startup: historical device-tree cleanup completed.");
			});
			this.log.debug("Startup: device-tree startup cleanup completed.");
		} catch (error) {
			this.log.warn(
				`Could not set existing Mill device trees offline: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Registers the device ID based on its MAC address and handles physical device replacement.
	 *
	 * @param device - The Mill heater device that was identified.
	 * @param deviceId - The newly identified device ID.
	 * @param previousDeviceId - The previously registered device ID, if available.
	 * @returns Whether the device was successfully identified.
	 */
	private async onDeviceIdentified(
		device: MillHeaterDevice,
		deviceId: string,
		previousDeviceId: string | undefined,
	): Promise<boolean> {
		const normalizedDeviceId = deviceId.toLowerCase();
		const normalizedOwnerHost = device.configuredHost.trim().toLowerCase();
		const normalizedPreviousDeviceId = previousDeviceId?.toLowerCase();

		// Stop API requests and wait for any pending requests to finish.
		if (normalizedPreviousDeviceId && normalizedPreviousDeviceId !== normalizedDeviceId) {
			await device.pauseApiRequests();
		}

		return this.deviceTreeCleanupMutex.runExclusive(async () => {
			/**
			 * Retires the previous device identity if the new identity cannot be accepted.
			 */
			const retirePreviousDeviceTree = async (): Promise<void> => {
				if (!normalizedPreviousDeviceId || normalizedPreviousDeviceId === normalizedDeviceId) {
					return;
				}

				await this.setDeviceUnreachable(normalizedPreviousDeviceId, true);

				await this.extendObject(normalizedPreviousDeviceId, {
					native: {
						host: "",
						ownerHost: normalizedOwnerHost,
						retiredAt: Date.now(),
					},
				});

				if (this.devicesById.get(normalizedPreviousDeviceId) === device) {
					this.devicesById.delete(normalizedPreviousDeviceId);
				}
			};

			// Check whether another running device already owns this MAC address.
			const currentOwner = this.devicesById.get(normalizedDeviceId);

			if (currentOwner && currentOwner !== device) {
				this.log.error(
					`MAC address ${normalizedDeviceId} is already assigned to ${currentOwner.userDefinedName} (${currentOwner.configuredHost}); refusing duplicate device ${device.userDefinedName} (${device.configuredHost}).`,
				);

				await retirePreviousDeviceTree();
				return false;
			}

			// Check the persistent ownership information of an existing device tree.
			const existingTree = await this.getObjectAsync(normalizedDeviceId);

			if (existingTree && existingTree.type !== "device") {
				this.log.error(
					`Object ${normalizedDeviceId} exists but is not a device tree; refusing claim by ${device.userDefinedName}.`,
				);
				await retirePreviousDeviceTree();
				return false;
			}

			if (existingTree) {
				const native =
					typeof existingTree.native === "object" ? (existingTree.native as Record<string, unknown>) : {};

				const ownerHost = typeof native.ownerHost === "string" ? native.ownerHost.trim().toLowerCase() : "";

				const storedHost = typeof native.host === "string" ? native.host.trim().toLowerCase() : "";

				// Consider both the permanent owner and the currently assigned host.
				const recordedHosts: string[] = [];

				if (ownerHost) {
					recordedHosts.push(ownerHost);
				}

				if (storedHost && !recordedHosts.includes(storedHost)) {
					recordedHosts.push(storedHost);
				}

				// An existing tree without any trustworthy ownership information
				// must not be claimed automatically.
				if (recordedHosts.length === 0) {
					this.log.error(
						`MAC address ${normalizedDeviceId} belongs to an existing device tree without a recorded owner; refusing claim by ${device.userDefinedName} (${device.configuredHost}).`,
					);

					await retirePreviousDeviceTree();
					return false;
				}

				// A different owner that is still configured retains exclusive ownership.
				const conflictingOwner = recordedHosts.find(
					host => host !== normalizedOwnerHost && this.configuredDeviceHosts.has(host),
				);

				if (conflictingOwner) {
					this.log.error(
						`MAC address ${normalizedDeviceId} is already assigned to configured host ${conflictingOwner}; refusing claim by ${device.userDefinedName} (${device.configuredHost}).`,
					);

					await retirePreviousDeviceTree();
					return false;
				}
			}
			// Persist the accepted ownership before registering the device.
			if (existingTree) {
				await this.extendObject(normalizedDeviceId, {
					native: {
						host: device.configuredHost,
						ownerHost: normalizedOwnerHost,
						retiredAt: 0,
					},
				});
			}
			// Keep the old tree and its values, mark it offline and remove its write routing.
			if (normalizedPreviousDeviceId && normalizedPreviousDeviceId !== normalizedDeviceId) {
				const oldUnreachableStateId = `${normalizedPreviousDeviceId}.info.unreachable`;

				this.log.debug(`MAC change: setting ${oldUnreachableStateId} to true.`);

				await this.setDeviceUnreachable(normalizedPreviousDeviceId, true);

				this.log.debug(`MAC change: setDeviceUnreachable completed for ${normalizedPreviousDeviceId}.`);

				this.log.debug(`MAC change: retiring previous device tree ${normalizedPreviousDeviceId}.`);
				await this.extendObject(normalizedPreviousDeviceId, {
					native: {
						host: "",
						ownerHost: normalizedOwnerHost,
						retiredAt: Date.now(),
					},
				});
				this.log.debug(`MAC change: extendObject completed for ${normalizedPreviousDeviceId}.`);

				if (this.devicesById.get(normalizedPreviousDeviceId) === device) {
					this.devicesById.delete(normalizedPreviousDeviceId);
				}
			}

			// Claim the MAC only after all ownership checks have succeeded.
			this.devicesById.set(normalizedDeviceId, device);
			this.log.debug(`MAC change: registered ${normalizedDeviceId} for ${device.userDefinedName}.`);

			return true;
		});
	}

	/** Update adapter-level connection state: true when at least one configured device is connected. */
	private updateInstanceConnectionState(): void {
		if (this.isUnloading) {
			return;
		}

		const connected = this.devices.some(device => !device.isUnreachable);
		this.log.debug(
			`Adapter connection state: ${connected}; devices: ${this.devices.map(device => `${device.name}=${device.isUnreachable ? "unreachable" : "reachable"}`).join(", ")}.`,
		);
		this.setStateChanged("info.connection", connected, true);
	}

	/**
	 * Handles Admin requests for one-shot Mill mDNS discovery.
	 *
	 * The Admin sends its current table contents, including unsaved edits. The adapter
	 * returns a merged table draft; it never writes the instance configuration itself.
	 *
	 * @param obj - Message received from the Admin instance.
	 */
	private async onMessage(obj: ioBroker.Message): Promise<void> {
		if (obj.command !== "discoverMillDevices" || !obj.callback) {
			return;
		}

		const respond = (answer: Record<string, unknown>): void => {
			this.sendTo(obj.from, obj.command, answer, obj.callback);
		};

		const payload =
			typeof obj.message === "object" && obj.message !== null
				? (obj.message as Record<string, unknown>)
				: undefined;
		if (!payload || !Array.isArray(payload.devices)) {
			respond({ error: "invalidDiscoveryRequest" });
			return;
		}

		if (this.isUnloading) {
			respond({ error: "discoveryCancelled" });
			return;
		}
		if (this.mdnsDiscoveryRunning) {
			respond({ error: "discoveryAlreadyRunning" });
			return;
		}
		if (payload.devices.length >= MAX_DEVICE_TREES) {
			respond({ result: "deviceLimitReached" });
			return;
		}

		this.mdnsDiscoveryRunning = true;
		const timers: MillDiscoveryTimers<NonNullable<ReturnType<Millheater["setTimeout"]>>> = {
			schedule: (callback, delayMs) => this.setTimeout(callback, delayMs),
			cancel: timer => this.clearTimeout(timer),
		};
		const discovery = new MillMdnsDiscovery(timers, undefined, message => this.log.debug(message));
		const abortController = new AbortController();
		this.mdnsDiscovery = discovery;
		this.mdnsAbortController = abortController;

		try {
			await this.setState("info.discoveryRunning", true, true);
			const candidates = await discovery.scan();
			if (abortController.signal.aborted) {
				respond({ error: "discoveryCancelled" });
				return;
			}

			const configuredHosts = new Set<string>();
			for (const host of this.configuredDeviceHosts) {
				configuredHosts.add(normalizeMillHost(host));
			}
			for (const device of this.devices) {
				configuredHosts.add(normalizeMillHost(device.configuredHost));
			}
			for (const row of payload.devices) {
				if (row && typeof row === "object") {
					const host = (row as Record<string, unknown>).host;
					if (typeof host === "string" && isValidDeviceHost(host.trim())) {
						configuredHosts.add(normalizeMillHost(host));
					}
				}
			}

			const knownMacAddresses = await this.getKnownDeviceMacAddresses(configuredHosts);
			const verificationTimeout = Math.min(this.apiTimeout > 0 ? this.apiTimeout * 1000 : 3_000, 3_000);
			const merged = await verifyAndMergeMillDevices(
				candidates,
				payload.devices,
				knownMacAddresses,
				verificationTimeout,
				MAX_DEVICE_TREES,
				timers,
				abortController.signal,
			);
			const pendingHosts = mergePendingDiscoveryHosts(
				merged.devices,
				payload._newlyDiscoveredHosts,
				merged.newlyDiscoveredHosts,
			);

			const rejectionDetails = Object.entries(merged.rejectedCandidateReasons)
				.map(([reason, count]) => `${count} ${reason}`)
				.join(", ");
			const summaryParts = [
				`${candidates.length} candidate(s)`,
				`${merged.newlyDiscoveredHosts.length} added`,
				`${merged.skippedConfiguredHosts} configured-host duplicate(s)`,
				`${merged.skippedKnownMacs} known-MAC duplicate(s)`,
				`${merged.rejectedCandidates} verification failure(s)`,
			];
			this.log.debug(
				`mDNS discovery: ${summaryParts.join(", ")}${rejectionDetails ? ` (${rejectionDetails})` : ""}.`,
			);

			if (merged.devices.length >= MAX_DEVICE_TREES && merged.newlyDiscoveredHosts.length === 0) {
				respond({ result: "deviceLimitReached" });
				return;
			}

			respond({
				native: {
					devices: merged.devices,
					_newlyDiscoveredHosts: pendingHosts,
				},
				result: merged.newlyDiscoveredHosts.length > 0 ? "devicesFound" : "noNewDevices",
				args: merged.newlyDiscoveredHosts.length > 0 ? [String(merged.newlyDiscoveredHosts.length)] : [],
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.log.warn(`Mill mDNS discovery failed: ${sanitizeLogMessage(message)}`);
			respond({ error: abortController.signal.aborted ? "discoveryCancelled" : "discoveryFailed" });
		} finally {
			if (this.mdnsDiscovery === discovery) {
				this.mdnsDiscovery = undefined;
			}
			if (this.mdnsAbortController === abortController) {
				this.mdnsAbortController = undefined;
			}
			this.mdnsDiscoveryRunning = false;
			try {
				await this.setState("info.discoveryRunning", false, true);
			} catch (error) {
				this.log.warn(
					`Could not reset the Mill discovery status: ${sanitizeLogMessage(error instanceof Error ? error.message : "unknown error")}`,
				);
			}
		}
	}

	/**
	 * Returns MAC identities that are already assigned to configured device hosts.
	 *
	 * Historical trees whose previous host is no longer configured remain available
	 * for rediscovery and can be reused by the existing device ownership logic.
	 *
	 * @param configuredHosts - Hosts in the saved config and current Admin draft.
	 * @returns MAC IDs already owned by a configured device.
	 */
	private async getKnownDeviceMacAddresses(configuredHosts: Set<string>): Promise<Set<string>> {
		const knownMacAddresses = new Set<string>();
		for (const device of this.devices) {
			if (device.id) {
				knownMacAddresses.add(device.id.toLowerCase());
			}
		}

		try {
			const deviceIds = await this.getDeviceTreeRows();
			const trees = await Promise.all(
				deviceIds.map(async id => {
					const object = await this.getObjectAsync(id);
					const native =
						object && typeof object.native === "object" ? (object.native as Record<string, unknown>) : {};
					return { id, host: native.host, ownerHost: native.ownerHost };
				}),
			);
			for (const deviceId of getConfiguredMillDeviceMacAddresses(trees, configuredHosts)) {
				knownMacAddresses.add(deviceId);
			}
		} catch (error) {
			this.log.warn(
				`Could not check existing Mill device identities before discovery: ${sanitizeLogMessage(error instanceof Error ? error.message : String(error))}`,
			);
			throw new Error("Cannot safely verify existing Mill device identities.");
		}

		return knownMacAddresses;
	}

	/**
	 * Routes state changes from MAC-based device state IDs to the corresponding device object.
	 *
	 * @param id - The state ID that changed.
	 * @param state - The new state value, or `null`/`undefined` if unavailable.
	 */
	private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
		if (state && id.endsWith(".info.connection")) {
			this.log.debug(`Connection state update: ${id} = ${String(state.val)} (ack: ${state.ack})`);
		}
		if (!state || state.ack !== false || this.isUnloading) {
			return;
		}

		const namespacePrefix = `${this.namespace}.`;
		if (!id.startsWith(namespacePrefix)) {
			return;
		}

		const relativeId = id.slice(namespacePrefix.length);
		const separator = relativeId.indexOf(".");
		if (separator <= 0) {
			return;
		}

		const deviceId = relativeId.slice(0, separator).toLowerCase();
		const stateId = relativeId.slice(separator + 1);
		const device = this.devicesById.get(deviceId);
		if (!device) {
			this.log.debug(`Ignoring command for unknown Mill device ${deviceId}: ${stateId}.`);
			return;
		}

		void device.handleStateChange(stateId, state).catch(error => {
			this.log.error(
				`Failed to handle state change ${id}: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	}

	/**
	 * Stops all devices and waits until their API mutexes have been released.
	 *
	 * @param callback - The callback to invoke once unloading is complete.
	 */
	private onUnload(callback: () => void): void {
		if (this.isUnloading) {
			callback();
			return;
		}

		this.isUnloading = true;
		this.log.info("Mill Heater Adapter is shutting down.");

		this.mdnsAbortController?.abort();
		const discoveryStop = this.mdnsDiscovery?.stop() ?? Promise.resolve();

		void Promise.allSettled([...this.devices.map(device => device.unload()), discoveryStop]).then(results => {
			for (const result of results) {
				if (result.status === "rejected") {
					this.log.error(
						`Error while stopping a Mill device: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
					);
				}
			}
			// Reset the adapter-level connection state before completing shutdown.
			// Use setState so shutdown waits for the offline state to be written before calling the callback.
			// setStateChanged does not return a Promise that can be awaited.
			void this.setState("info.connection", false, true)
				.catch(error => {
					this.log.error(
						`Could not reset adapter connection state: ${error instanceof Error ? error.message : String(error)}`,
					);
				})
				.finally(callback);
		});
	}
}

if (require.main !== module) {
	module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Millheater(options);
} else {
	(() => new Millheater())();
}
