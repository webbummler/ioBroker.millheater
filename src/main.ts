/**
 * ioBroker Mill Heater Adapter
 *
 * One adapter instance can manage multiple Mill devices. Each physical
 * device is represented by its own MillHeaterDevice instance, which owns
 * its API mutex, connection state and polling timers.
 */

import { isDeepStrictEqual } from "node:util";
import { Mutex } from "async-mutex";
import * as utils from "@iobroker/adapter-core";
import { MillHeaterDevice, type MillHeaterDeviceCallbacks, type MillHeaterDeviceConfig } from "./lib/millHeaterDevice";
import { DEVICE_CHANNELS, DEVICE_STATES } from "./lib/deviceStates";
import { MillDeviceManagement } from "./lib/deviceManagement";
import { CONSUMPTION_STATES, ConsumptionMeter, QUALITY_BAD } from "./lib/consumptionMeter";
import { getConfiguredMillDeviceMacAddresses } from "./lib/millDeviceIdentity";
import { MillMdnsDiscovery } from "./lib/millMdnsDiscovery";
import {
	MAX_MILL_DEVICES,
	MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS,
	type MillDiscoveryTimers,
} from "./lib/millDiscoveryTypes";
import {
	getMillDiscoveryRequestRejection,
	runMillDiscoveryWithStatus,
	mergePendingDiscoveryHosts,
	verifyAndMergeMillDevices,
} from "./lib/millDiscoveryWorkflow";
import { isValidDeviceHost, normalizeHost, normalizeHostIfValid, sanitizeLogMessage } from "./lib/utils";

interface ConfiguredMillDevice extends MillHeaterDeviceConfig {
	host: string;
}

/** Common state metadata fields controlled by DEVICE_STATES. */
const ADAPTER_MANAGED_STATE_COMMON_KEYS = [
	"name",
	"desc",
	"type",
	"role",
	"read",
	"write",
	"unit",
	"min",
	"max",
	"step",
	"states",
	"def",
] as const;

class Millheater extends utils.Adapter {
	private readonly devices: MillHeaterDevice[] = [];
	private readonly devicesById = new Map<string, MillHeaterDevice>();
	private readonly consumptionMeters = new Map<MillHeaterDevice, ConsumptionMeter>();
	private readonly deviceTreeCleanupMutex = new Mutex();
	// Device manager cards in the admin; registers its own message handler for dm:* commands.
	private readonly deviceManagement: MillDeviceManagement;

	private isUnloading = false;
	private configuredDeviceHosts = new Set<string>();
	private mdnsDiscovery: MillMdnsDiscovery<NonNullable<ReturnType<Millheater["setTimeout"]>>> | undefined;
	private mdnsAbortController: AbortController | undefined;
	private mdnsDiscoveryRunning = false;
	// Lets shutdown wait until the accepted discovery request has reset its public status.
	private mdnsDiscoveryTask: Promise<void> = Promise.resolve();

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
		if (configuredDevices.length > MAX_MILL_DEVICES) {
			const message = `A maximum of ${MAX_MILL_DEVICES} Mill devices can be configured.`;
			this.log.error(message);
			this.terminate(message, utils.EXIT_CODES.INVALID_ADAPTER_CONFIG);
			return;
		}

		this.configuredDeviceHosts = new Set(configuredDevices.map(device => normalizeHost(device.host, 80)));
		if (configuredDevices.length === 0) {
			this.log.info(
				"No Mill devices configured yet. Add one in the Admin instance settings or search for devices.",
			);
		}

		await this.createInstanceInfoObjects();

		await this.prepareExistingDeviceTrees();
		this.subscribeStates("*");

		this.log.info("Configuration loaded.");
		this.log.info(`HTTP timeout: ${this.apiTimeout}`);
		this.log.info(`Polling interval 1: ${this.pollInterval1} seconds`);
		this.log.info(`Polling interval 2: ${this.pollInterval2} seconds`);
		this.log.info(`${configuredDevices.length} Mill device(s) configured.`);

		const callbacks: MillHeaterDeviceCallbacks = {
			onIdentified: (device, deviceId, previousDeviceId) =>
				this.onDeviceIdentified(device, deviceId, previousDeviceId),
			createObjects: async device => {
				await this.createDeviceObjects(device);
				if (device.id && !this.isUnloading) {
					try {
						await this.consumptionMeters.get(device)?.start(device.id);
					} catch (error) {
						const reason = error instanceof Error ? error.message : String(error);
						this.log.warn(
							`Consumption measurement could not be started for ${device.userDefinedName}: ${reason}. ` +
								"The Mill device will continue to work.",
						);
					}
				}
			},
			onConnectionChanged: () => this.updateInstanceConnectionState(),
			onPowerReported: (device, report) => this.consumptionMeters.get(device)?.onMillPower(report),
		};

		// Allow one missed fast poll cycle. Each cycle can spend up to two HTTP timeouts.
		const maxPollGapMs = (2 * this.pollInterval1 + 4 * this.apiTimeout) * 1000;

		for (const config of configuredDevices) {
			const device = new MillHeaterDevice(
				this,
				config,
				callbacks,
				this.apiTimeout,
				this.pollInterval1,
				this.pollInterval2,
			);
			this.devices.push(device);
			this.consumptionMeters.set(
				device,
				new ConsumptionMeter(this, {
					name: device.userDefinedName,
					maxPollGapMs,
				}),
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

				const hostKey = normalizeHost(host, 80);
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
					showEnergyInDeviceManager: candidate.showEnergyInDeviceManager === true,
				});
			}
		}

		return result;
	}

	/** Create the adapter-level information channel and aggregate connection state. */
	private async createInstanceInfoObjects(): Promise<void> {
		await this.setObjectNotExists("info", {
			type: "channel",
			common: { name: "Information" },
			native: {},
		});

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
				def: false,
			},
			native: {},
		});

		await this.setObjectNotExists("info.discoveryRunning", {
			type: "state",
			common: {
				"name": {
					"en": "Admin device discovery running",
					"de": "Gerätesuche in Admin läuft",
					"ru": "Выполняется поиск устройств в Admin",
					"pt": "Pesquisa de dispositivos no Admin em curso",
					"nl": "Apparaatdetectie in Admin actief",
					"fr": "Recherche d’appareils dans Admin en cours",
					"it": "Ricerca dispositivi in Admin in corso",
					"es": "Búsqueda de dispositivos en Admin en curso",
					"pl": "Wyszukiwanie urządzeń w Admin jest uruchomione",
					"uk": "Пошук пристроїв в Admin виконується",
					"zh-cn": "Admin 正在搜索设备"
				},
				"desc": {
					"en": "Indicates whether a manual Mill device search is currently running in Admin. The Admin interface uses this status to show the search message and prevent edits to the device table during discovery.",
					"de": "Zeigt an, ob in Admin gerade eine manuelle Mill-Gerätesuche läuft. Die Admin-Oberfläche verwendet diesen Status für den Suchhinweis und verhindert Änderungen an der Gerätetabelle während der Suche.",
					"ru": "Указывает, выполняется ли в Admin ручной поиск устройств Mill. Интерфейс Admin использует этот статус для отображения сообщения о поиске и предотвращения изменений таблицы устройств во время поиска.",
					"pt": "Indica se está a decorrer uma pesquisa manual de dispositivos Mill no Admin. A interface Admin utiliza este estado para apresentar a mensagem de pesquisa e impedir alterações à tabela de dispositivos durante a pesquisa.",
					"nl": "Geeft aan of er momenteel handmatig naar Mill-apparaten wordt gezocht in Admin. De Admin-interface gebruikt deze status om het zoekbericht weer te geven en wijzigingen aan de apparaattabel tijdens het zoeken te voorkomen.",
					"fr": "Indique si une recherche manuelle d’appareils Mill est en cours dans Admin. L’interface Admin utilise cet état pour afficher le message de recherche et empêcher toute modification du tableau des appareils pendant la recherche.",
					"it": "Indica se è in corso una ricerca manuale dei dispositivi Mill in Admin. L’interfaccia Admin utilizza questo stato per mostrare il messaggio di ricerca e impedire modifiche alla tabella dei dispositivi durante la ricerca.",
					"es": "Indica si se está realizando una búsqueda manual de dispositivos Mill en Admin. La interfaz Admin utiliza este estado para mostrar el mensaje de búsqueda e impedir cambios en la tabla de dispositivos durante la búsqueda.",
					"pl": "Informuje, czy w Admin trwa ręczne wyszukiwanie urządzeń Mill. Interfejs Admin używa tego stanu do wyświetlania komunikatu o wyszukiwaniu i blokowania zmian w tabeli urządzeń na czas wyszukiwania.",
					"uk": "Вказує, чи виконується в Admin ручний пошук пристроїв Mill. Інтерфейс Admin використовує цей стан, щоб показувати повідомлення про пошук і запобігати змінам у таблиці пристроїв під час пошуку.",
					"zh-cn": "用于指示 Admin 中是否正在手动搜索 Mill 设备。Admin 界面使用此状态显示搜索提示，并在搜索期间禁止修改设备表格。"
				},
				"type": "boolean",
				"role": "indicator.working",
				"read": true,
				"write": false,
				"def": false
			},
			native: {},
		});

		// Reset an interrupted discovery after an adapter restart.
		await this.setState("info.discoveryRunning", false, true);

		// Use setState because startup must wait until the initial offline state has been written.
		// setStateChanged does not return a Promise that can be awaited.
		await this.setState("info.connection", false, true);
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
	 * Marks the last power value of a device tree that is not being read as unavailable without erasing it.
	 *
	 * The cumulative energy total is intentionally retained.
	 *
	 * @param deviceId - MAC-based device ID.
	 */
	private async resetDevicePower(deviceId: string): Promise<void> {
		// Trees created by older versions do not have the state yet.
		if (!(await this.getObjectAsync(`${deviceId}.${CONSUMPTION_STATES.power}`))) {
			return;
		}
		const current = await this.getStateAsync(`${deviceId}.${CONSUMPTION_STATES.power}`);
		const lastValue = typeof current?.val === "number" && Number.isFinite(current.val) ? current.val : null;
		await this.setState(`${deviceId}.${CONSUMPTION_STATES.power}`, {
			val: lastValue,
			ack: true,
			q: QUALITY_BAD,
		});
		if (await this.getObjectAsync(`${deviceId}.${CONSUMPTION_STATES.powerStatus}`)) {
			await this.setState(`${deviceId}.${CONSUMPTION_STATES.powerStatus}`, "inactive", true);
		}
		if (await this.getObjectAsync(`${deviceId}.${CONSUMPTION_STATES.energyStatus}`)) {
			await this.setState(`${deviceId}.${CONSUMPTION_STATES.energyStatus}`, "inactive", true);
		}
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

		await this.deviceTreeCleanupMutex.runExclusive(async () => {
			const normalizedDeviceId = deviceId.toLowerCase();
			const normalizedHost = normalizeHost(device.configuredHost, 80);

			const deviceIds = await this.getDeviceTreeRows();

			// Retire an older MAC tree still associated with this host.
			// This also handles MAC changes detected immediately after an adapter restart.
			for (const existingDeviceId of deviceIds) {
				if (existingDeviceId === normalizedDeviceId) {
					continue;
				}
				if (this.devicesById.has(existingDeviceId)) {
					continue;
				}

				const existingObject = await this.getObjectAsync(existingDeviceId);
				if (!existingObject) {
					continue;
				}

				const native = existingObject.native as Record<string, unknown>;
				const existingHost = normalizeHostIfValid(native.host, 80) ?? "";

				if (existingHost !== normalizedHost) {
					continue;
				}

				await this.setDeviceUnreachable(existingDeviceId, true);

				await this.extendObject(existingDeviceId, {
					native: {
						host: "",
						ownerHost: normalizedHost,
						retiredAt: Date.now(),
					},
				});
			}

			// Only a genuinely new MAC-based device tree requires another slot.
			if (!deviceIds.includes(normalizedDeviceId)) {
				await this.cleanupDeviceTreesLocked(deviceIds, 1, normalizedHost);

				const remainingDeviceIds = await this.getDeviceTreeRows();
				if (remainingDeviceIds.length >= MAX_MILL_DEVICES) {
					throw new Error(
						`Cannot create device tree for ${deviceId}: the limit of ${MAX_MILL_DEVICES} device trees has been reached and no historical tree can safely be removed.`,
					);
				}
			}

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

			// The central startup pass already reconciles existing metadata,
			// including trees whose devices are currently offline.
			const existingDeviceObject = await this.getObjectAsync(deviceId);

			if (!existingDeviceObject || existingDeviceObject.type !== "device") {
				throw new Error(`Device object ${deviceId} is missing or is not a device during initialization.`);
			}

			await this.extendObject(deviceId, {
				common: {
					name: device.userDefinedName,
				},
				native: {
					host: device.configuredHost,
					ownerHost: normalizedHost,
					retiredAt: 0,
				},
			});

			for (const [id, name] of DEVICE_CHANNELS) {
				if (!device.isChannelSupported(id)) {
					continue;
				}

				await this.setObjectNotExists(`${deviceId}.${id}`, {
					type: "channel",
					common: { name },
					native: {},
				});
			}

			for (const state of DEVICE_STATES) {
				if (!device.isStateSupported(state.id)) {
					continue;
				}

				await this.setObjectNotExists(`${deviceId}.${state.id}`, {
					type: "state",
					common: state.common,
					native: {},
				});
			}

			// A new MAC starts unreachable until its status has been successfully processed.
			await this.setDeviceUnreachable(deviceId, true);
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
		const excess = deviceIds.length + additionalTrees - MAX_MILL_DEVICES;
		if (excess <= 0) {
			return 0;
		}

		const normalizedOwnerHost = ownerHost ? normalizeHostIfValid(ownerHost, 80) : undefined;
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

			const host = normalizeHostIfValid(native.host, 80) ?? "";

			const treeOwnerHost = normalizeHostIfValid(native.ownerHost, 80) ?? "";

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
				`Device tree limit of ${MAX_MILL_DEVICES} cannot be reached: ${excess - toDelete.length} additional tree(s) could not be removed because no safe historical candidates were available. Active device trees were preserved.`,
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

	/**
	 * Prepare existing device trees before configured devices start.
	 *
	 * This reconciles adapter-managed object metadata even when a physical
	 * device is currently offline and cannot identify itself.
	 */
	private async prepareExistingDeviceTrees(): Promise<void> {
		try {
			await this.deviceTreeCleanupMutex.runExclusive(async () => {
				const deviceIds = await this.getDeviceTreeRows();

				// Reconcile state metadata from one namespace-wide view. A failed view must
				// not prevent the existing trees from being marked offline.
				try {
					await this.migrateExistingDeviceStateMetadata();
				} catch (error) {
					this.log.warn(
						`Could not reconcile existing Mill state metadata: ${error instanceof Error ? error.message : String(error)}`,
					);
				}

				const offlineWrites: Promise<void>[] = [];

				for (const deviceId of deviceIds) {
					try {
						const object = await this.getObjectAsync(deviceId);
						if (object?.type === "device") {
							const deviceObject = object;
							// Migrate status metadata only when it differs from the current definition.
							const currentStatusStates = deviceObject.common.statusStates as
								Record<string, unknown> | undefined;
							const statusStates = (
								currentStatusStates &&
								typeof currentStatusStates === "object" &&
								!Array.isArray(currentStatusStates)
									? { ...currentStatusStates }
									: {}
							) as NonNullable<typeof deviceObject.common.statusStates>;
							const hasDeprecatedOnlineId = Object.prototype.hasOwnProperty.call(
								statusStates,
								"onlineId",
							);
							const needsOfflineIdUpdate = statusStates.offlineId !== "info.unreachable";

							if (hasDeprecatedOnlineId || needsOfflineIdUpdate) {
								delete statusStates.onlineId;
								statusStates.offlineId = "info.unreachable";

								if (hasDeprecatedOnlineId) {
									// setObject is required to remove onlineId; extendObject deep-merges.
									await this.setObject(deviceId, {
										...deviceObject,
										common: {
											...deviceObject.common,
											statusStates,
										},
									});
								} else {
									await this.extendObject(deviceId, {
										common: {
											statusStates: {
												offlineId: "info.unreachable",
											},
										},
									});
								}
							}

							const native =
								typeof object.native === "object" ? (object.native as Record<string, unknown>) : {};

							const host = normalizeHostIfValid(native.host, 80) ?? "";
							const ownerHost = normalizeHostIfValid(native.ownerHost, 80) ?? "";
							const currentRetiredAt =
								typeof native.retiredAt === "number" && Number.isFinite(native.retiredAt)
									? native.retiredAt
									: 0;

							if (host && this.configuredDeviceHosts.has(host)) {
								// Migrate existing active trees and refresh their ownership.
								if (currentRetiredAt !== 0 || ownerHost !== host) {
									await this.extendObject(deviceId, {
										native: {
											ownerHost: host,
											retiredAt: 0,
										},
									});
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
									await this.extendObject(deviceId, {
										native: {
											host: "",
											...(retainedOwnerHost ? { ownerHost: retainedOwnerHost } : {}),
											retiredAt,
										},
									});
								}
							}
						}
					} catch (error) {
						this.log.warn(
							`Could not prepare existing Mill device ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}

					// Keep the official unreachable state and its legacy mirror in sync.
					offlineWrites.push(
						this.setDeviceUnreachable(deviceId, true).catch(error => {
							this.log.warn(
								`Could not set existing Mill device ${deviceId} offline: ${error instanceof Error ? error.message : String(error)}`,
							);
						}),
						this.resetDevicePower(deviceId).catch(error => {
							this.log.warn(
								`Could not reset the power of existing Mill device ${deviceId}: ${error instanceof Error ? error.message : String(error)}`,
							);
						}),
					);
				}

				await Promise.all(offlineWrites);

				// Remove excess historical trees, but never active or unknown-owner trees.
				await this.cleanupDeviceTreesLocked(deviceIds);
			});
		} catch (error) {
			this.log.warn(
				`Could not prepare existing Mill device trees: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Synchronizes metadata of existing adapter-managed states without touching their values.
	 *
	 * Fields declared in DEVICE_STATES are authoritative. User-specific metadata such as
	 * common.custom, native metadata and state values remain untouched.
	 *
	 * The namespace-wide view avoids one object read per expected state.
	 */
	private async migrateExistingDeviceStateMetadata(): Promise<void> {
		const namespacePrefix = `${this.namespace}.`;
		const result = await this.getObjectViewAsync("system", "state", {
			startkey: namespacePrefix,
			endkey: `${namespacePrefix}\\u9999`,
		});
		const expectedCommonById = new Map(DEVICE_STATES.map(state => [state.id, state.common]));

		for (const row of result.rows) {
			if (typeof row.id !== "string" || !row.id.startsWith(namespacePrefix)) {
				continue;
			}

			const relativeId = row.id.slice(namespacePrefix.length);
			const separator = relativeId.indexOf(".");
			if (separator < 0 || !/^[0-9a-f]{12}$/i.test(relativeId.slice(0, separator))) {
				continue;
			}

			const stateDefinitionId = relativeId.slice(separator + 1);
			const expectedCommon = expectedCommonById.get(stateDefinitionId);
			const existingObject = row.value as ioBroker.StateObject | undefined;
			if (!expectedCommon || !existingObject?.common) {
				continue;
			}

			const existingCommon = existingObject.common as unknown as Record<string, unknown>;
			const updatedCommon = { ...existingCommon };
			let changed = false;

			for (const key of ADAPTER_MANAGED_STATE_COMMON_KEYS) {
				if (Object.prototype.hasOwnProperty.call(expectedCommon, key)) {
					const expectedValue = (expectedCommon as unknown as Record<string, unknown>)[key];
					if (!isDeepStrictEqual(existingCommon[key], expectedValue)) {
						updatedCommon[key] = expectedValue;
						changed = true;
					}
				} else if (Object.prototype.hasOwnProperty.call(updatedCommon, key)) {
					delete updatedCommon[key];
					changed = true;
				}
			}

			if (!changed) {
				continue;
			}

			try {
				// setObject replaces nested states maps and removes obsolete managed keys.
				// Spread the existing object/common first to preserve custom and native metadata.
				await this.setObject(relativeId, {
					...existingObject,
					common: updatedCommon as ioBroker.StateObject["common"],
				});
			} catch (error) {
				this.log.warn(
					`Could not update metadata for existing Mill state ${relativeId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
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
		const normalizedOwnerHost = normalizeHost(device.configuredHost, 80);
		const normalizedPreviousDeviceId = previousDeviceId?.toLowerCase();

		// Stop API requests and wait for any pending requests to finish.
		if (normalizedPreviousDeviceId && normalizedPreviousDeviceId !== normalizedDeviceId) {
			await device.pauseApiRequests();
			// Started again for the new tree once its objects exist.
			await this.consumptionMeters.get(device)?.stop();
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

				const ownerHost = normalizeHostIfValid(native.ownerHost, 80) ?? "";

				const storedHost = normalizeHostIfValid(native.host, 80) ?? "";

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
			}

			// Claim the MAC only after all ownership checks have succeeded.
			this.devicesById.set(normalizedDeviceId, device);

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

		const rejection = getMillDiscoveryRequestRejection(obj.message, this.isUnloading, this.mdnsDiscoveryRunning);
		if (rejection) {
			if (rejection === "deviceLimitReached") {
				respond({ result: rejection });
			} else {
				respond({ error: rejection });
			}
			return;
		}

		const payload = obj.message as Record<string, unknown> & { devices: unknown[] };

		this.mdnsDiscoveryRunning = true;
		let resolveDiscoveryTask: (() => void) | undefined;
		this.mdnsDiscoveryTask = new Promise<void>(resolve => {
			resolveDiscoveryTask = resolve;
		});
		const timers: MillDiscoveryTimers<NonNullable<ReturnType<Millheater["setTimeout"]>>> = {
			schedule: (callback, delayMs) => this.setTimeout(callback, delayMs),
			cancel: timer => this.clearTimeout(timer),
		};
		const discovery = new MillMdnsDiscovery(timers, undefined, message => this.log.debug(message));
		const abortController = new AbortController();
		this.mdnsDiscovery = discovery;
		this.mdnsAbortController = abortController;

		try {
			await runMillDiscoveryWithStatus(
				async running => {
					await this.setState("info.discoveryRunning", running, true);
				},
				async () => {
					const candidates = await discovery.scan();
					if (abortController.signal.aborted) {
						respond({ error: "discoveryCancelled" });
						return;
					}

					// Use the current Admin draft as the source of truth. The adapter's saved
					// devices may differ while the user is editing an empty or modified table.
					const configuredHostMap = this.getConfiguredMillDeviceHostMap(payload.devices);
					const configuredHosts = new Set(configuredHostMap.keys());

					const knownMacAddresses = await this.getKnownDeviceMacAddresses(configuredHosts);
					const verificationTimeout = Math.min(
						this.apiTimeout > 0 ? this.apiTimeout * 1000 : MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS,
						MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS,
					);
					const merged = await verifyAndMergeMillDevices(
						candidates,
						payload.devices,
						configuredHosts,
						knownMacAddresses,
						verificationTimeout,
						MAX_MILL_DEVICES,
						timers,
						abortController.signal,
					);
					const pendingHostMap = this.getConfiguredMillDeviceHostMap(merged.devices);
					const pendingHosts = mergePendingDiscoveryHosts(
						pendingHostMap,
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

					if (merged.devices.length >= MAX_MILL_DEVICES && merged.newlyDiscoveredHosts.length === 0) {
						respond({ result: "deviceLimitReached" });
						return;
					}

					respond({
						native: {
							devices: merged.devices,
							_newlyDiscoveredHosts: pendingHosts,
						},
						result: merged.newlyDiscoveredHosts.length > 0 ? "devicesFound" : "noNewDevices",
						args:
							merged.newlyDiscoveredHosts.length > 0 ? [String(merged.newlyDiscoveredHosts.length)] : [],
					});
				},
				error => {
					this.log.warn(
						`Could not reset the Mill discovery status: ${sanitizeLogMessage(error instanceof Error ? error.message : "unknown error")}`,
					);
				},
			);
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
			resolveDiscoveryTask?.();
		}
	}

	/**
	 * Extracts valid hosts from the current Admin draft and indexes them by normalized endpoint.
	 *
	 * The map value preserves the trimmed spelling used in the Admin table for pending-row markers.
	 *
	 * @param configuredRows - Current Admin device rows, including unsaved edits.
	 * @returns Map of normalized host keys to their trimmed Admin-table values.
	 */
	private getConfiguredMillDeviceHostMap(configuredRows: unknown): Map<string, string> {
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
			result.set(normalizeHost(trimmedHost, 80), trimmedHost);
		}

		return result;
	}

	/**
	 * Returns MAC identities that should be treated as known by the current Admin draft.
	 *
	 * The saved runtime config is deliberately not used because Admin may send an
	 * unsaved draft. Historical trees can be reused after their API identity is verified.
	 *
	 * @param configuredHosts - Hosts present in the current Admin draft.
	 * @returns MAC IDs already represented by the current draft or conservatively retained.
	 */
	private async getKnownDeviceMacAddresses(configuredHosts: Set<string>): Promise<Set<string>> {
		const knownMacAddresses = new Set<string>();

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
		if (this.isUnloading) {
			return;
		}
		// Consumption settings and subscribed external data points are handled independently of Mill commands.
		for (const meter of this.consumptionMeters.values()) {
			if (meter.usesState(id)) {
				void meter.handleStateChange(id, state).catch(error => {
					this.log.warn(
						`Failed to handle consumption state change ${id}: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
		}
		// No state below the consumption channel is a Mill API command, including read-only outputs.
		if (id.startsWith(`${this.namespace}.`) && id.includes(".consumption.")) {
			return;
		}
		if (!state || state.ack !== false) {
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

		// Wait for the complete request, not only the mDNS scan, so its status reset has finished.
		const discoveryTask = this.mdnsDiscoveryTask;
		void Promise.allSettled([
			...this.devices.map(device => device.unload()),
			...[...this.consumptionMeters.values()].map(meter => meter.stop()),
			discoveryStop,
			discoveryTask,
		]).then(results => {
			for (const result of results) {
				if (result.status === "rejected") {
					this.log.error(
						`Error while stopping a Mill device: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
					);
				}
			}
			// Reset adapter status states before completing shutdown.
			// Use setState so shutdown waits for the values to be written; setStateChanged cannot be awaited.
			const connectionReset = this.setState("info.connection", false, true).catch(error => {
				this.log.error(
					`Could not reset adapter connection state: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
			const discoveryReset = this.setState("info.discoveryRunning", false, true).catch(error => {
				this.log.warn(
					`Could not reset Mill discovery status: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
			void Promise.all([connectionReset, discoveryReset]).finally(callback);
		});
	}
}

if (require.main !== module) {
	module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Millheater(options);
} else {
	(() => new Millheater())();
}
