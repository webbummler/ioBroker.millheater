/**
 * Handles the local API communication and polling for one Mill device.
 *
 * Each instance owns its API mutex, connection state and polling timers.
 */

import * as http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { E_ALREADY_LOCKED, E_CANCELED, Mutex, tryAcquire } from "async-mutex";
import { sanitizeLogMessage, formatTimestamp, parseLocalDateTime, isValidNumber } from "./utils";
import { isThermostatMode, MODE_OFF } from "./deviceManagement";
import type { MillPowerReport } from "./millPowerReport";

/**
 * Configuration settings for a Mill heater device.
 */
export interface MillHeaterDeviceConfig {
	/** Optional user defined device name for identification in the adapter. */
	userDefinedName?: string;
	/** IP address or hostname of the Mill heater, optionally including a TCP port. */
	host: string;
	/** Whether polling should continue while the heater is switched off. */
	pollWhenOff: boolean;
	/** Whether total energy is shown on this device's Device Manager card. */
	showEnergyInDeviceManager?: boolean;
}

/**
 * Status information returned by the Mill /status endpoint.
 */
export interface HeaterStatus {
	/** Device name reported by the heater. */
	modelName: string | undefined;
	/** Custom name assigned to the heater. */
	customName: string | undefined;
	/** Firmware version of the heater. */
	version: string | undefined;
	/** Current operation key reported by the heater. */
	operationKey: string | undefined;
	/** MAC address of the heater's network interface. */
	macAddress: string | undefined;
}

/**
 * Settings returned by the Mill API for open-window detection.
 */
interface OpenWindowSettings {
	enabled: boolean;
	drop_temperature_threshold: number;
	drop_time_range: number;
	increase_temperature_threshold: number;
	increase_time_range: number | undefined;
	max_time: number;
}

type OpenWindowSettingKey = keyof OpenWindowSettings;

/**
 * PID parameters returned by the Mill API for panel heaters.
 */
interface PidParameters {
	kp: number;
	ki: number;
	kd: number;
	kd_filter_N: number;
	windup_limit_percentage: number;
}

type PidParameterKey = keyof PidParameters;

/** Maps ioBroker state keys to the corresponding Mill API temperature types. */
const TEMPERATURE_PRESET_TYPES = {
	comfort: "Comfort",
	sleep: "Sleep",
	away: "Away",
} as const;

type TemperaturePresetKey = keyof typeof TEMPERATURE_PRESET_TYPES;

/**
 * All ETemperatureType values are supported by the weekly-program endpoint.
 * Timer endpoints support only Normal, Off and AlwaysHeating.
 */
const WEEKLY_PROGRAM_TEMPERATURE_TYPES = new Set(["Comfort", "Sleep", "Away", "Normal", "Off", "AlwaysHeating"]);

/** Weekday labels used by mill-local for its JSON representation. */
const WEEKLY_PROGRAM_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** Temperature types supported by the non-repeatable-timers endpoint. */
const NON_REPEATABLE_TIMER_TYPES = new Set(["Normal", "Off", "AlwaysHeating"]);

/** Functions provided by the adapter for managing the device object tree. */
export interface MillHeaterDeviceCallbacks {
	/** Registers the MAC-based ID and handles duplicate IDs or an ID change. */
	onIdentified: (
		device: MillHeaterDevice,
		deviceId: string,
		previousDeviceId: string | undefined,
	) => Promise<boolean>;
	/** Creates or updates this device's ioBroker object tree. */
	createObjects: (device: MillHeaterDevice) => Promise<void>;
	/** Updates the aggregate instance connection state. */
	onConnectionChanged: (device: MillHeaterDevice) => void;
	/** Receives the power reported by the device with every poll, including failed polls. */
	onPowerReported?: (device: MillHeaterDevice, report: MillPowerReport) => void;
}

/**
 * Normalizes a MAC address to a stable ioBroker object ID.
 *
 * @param macAddress macAddress to normalize
 */
export function normalizeMacAddress(macAddress: string): string | undefined {
	const normalized = macAddress.replace(/[:-]/g, "").trim().toLowerCase();
	return /^[0-9a-f]{12}$/.test(normalized) ? normalized : undefined;
}

/** Supported Mill device types. */
export enum MillDeviceType {
	Convection = "Convection",
	Oil = "Oil",
	Panel = "Panel",
	Storage = "Storage",
	WiFiSocket = "Wi-Fi Socket",
	Unknown = "Unknown",
}

/**
 * Determines the supported Mill device type from the API model name.
 *
 * @param modelName API model name
 */
export function detectDeviceType(modelName: string | undefined): MillDeviceType {
	const normalized = modelName?.toLowerCase() ?? "";

	if (normalized.includes("convection")) {
		return MillDeviceType.Convection;
	}
	if (normalized.includes("oil")) {
		return MillDeviceType.Oil;
	}
	if (normalized.includes("panel")) {
		return MillDeviceType.Panel;
	}
	if (normalized.includes("socket")) {
		return MillDeviceType.WiFiSocket;
	}
	if (normalized.includes("storage")) {
		return MillDeviceType.Storage;
	}

	return MillDeviceType.Unknown;
}

/**
 * Details of a failed API request. Only filled in when the caller passes it to callApi(), which marks the
 * endpoint as optional: failures are then logged at debug level and left to the caller.
 */
export interface ApiFailure {
	/** HTTP status code of a non-2xx response. */
	httpStatus?: number;
	/** Value of the "status" field of the response if it was not "ok". */
	apiStatus?: string;
	/** Network or protocol error without a usable HTTP response. */
	networkError?: string;
}

/** Response status the Mill API reports when it fails to process a request (comes with HTTP 503). */
const API_STATUS_RESPONSE_BODY_FAILED = "Failed to create response body";

/** Value the device reports as time-zone offset as long as no offset has been set. */
export const TIMEZONE_OFFSET_NOT_SET = 1440;

/**
 * Support of the optional /timezone-offset endpoint.
 *
 * The endpoint is broken in newer firmware versions: the openHAB Mill LAN binding
 * (github.com/Nadahar/Mill-LAN-openHAB-Binding, issue #1, CHANGELOG 1.0.2) reports HTTP 503 for
 * GET /timezone-offset on panel heaters from firmware 0x260422 on, also after setting the offset again.
 * Other devices answer with a 4xx because they do not know the endpoint at all.
 */
export enum TimezoneOffsetSupport {
	/** Not checked yet, or the last check gave no clear answer. */
	Unknown = "unknown",
	/** The device returned a valid offset or 1440 (not set). */
	Supported = "supported",
	/** The device does not know the endpoint (HTTP 4xx). */
	Missing = "missing",
	/** The endpoint fails in this firmware (HTTP 5xx or "Failed to create response body"). */
	Broken = "broken",
}

/**
 * Checks whether a value is a time-zone offset the Mill API accepts.
 *
 * @param value - Value to check
 * @returns Whether the value is an integer between -840 and +720 minutes
 */
export function isValidTimezoneOffset(value: unknown): value is number {
	return isValidNumber(value, { integer: true, min: -840, max: 720 });
}

/**
 * Classifies the answer of GET /timezone-offset. Pure, for tests.
 *
 * @param data - Parsed response, undefined if the request failed
 * @param failure - Failure details of the request
 * @returns Support of the endpoint; Unknown if the answer does not allow a decision
 */
export function classifyTimezoneOffset(
	data: Record<string, unknown> | undefined,
	failure: ApiFailure,
): TimezoneOffsetSupport {
	if (data) {
		return isValidTimezoneOffset(data.timezone_offset) || data.timezone_offset === TIMEZONE_OFFSET_NOT_SET
			? TimezoneOffsetSupport.Supported
			: TimezoneOffsetSupport.Unknown;
	}
	if (
		failure.apiStatus === API_STATUS_RESPONSE_BODY_FAILED ||
		(failure.httpStatus !== undefined && failure.httpStatus >= 500)
	) {
		return TimezoneOffsetSupport.Broken;
	}
	if (failure.httpStatus !== undefined && failure.httpStatus >= 400) {
		return TimezoneOffsetSupport.Missing;
	}
	// Network errors, skipped requests and other answers: decide at the next poll.
	return TimezoneOffsetSupport.Unknown;
}

/**
 * Reads the heating level of an oil heater from GET /oil-heater-power.
 * The devices answer with "value" (as in the response example of the Mill documentation), the table of the
 * documentation names the field "heating_level_percentage"; both are accepted.
 *
 * @param data - Parsed response
 * @returns Heating level in percent, undefined if the response contains none
 */
export function readHeatingLevelPercentage(data: Record<string, unknown>): number | undefined {
	for (const value of [data.value, data.heating_level_percentage]) {
		if (isValidNumber(value)) {
			return value;
		}
	}
	return undefined;
}

/**
 * Represents a single Mill heater device and manages its API communication,
 * polling intervals and state updates.
 */
export class MillHeaterDevice {
	/** Device types required by model-specific channels; all other channels are shared by every model. */
	private static readonly DEVICE_CHANNEL_TYPES: Partial<Record<string, MillDeviceType>> = {
		"settings.pid_parameters": MillDeviceType.Panel,
	};
	/** Device types required by model-specific states; all other states are shared by every model. */
	private static readonly DEVICE_STATE_TYPES: Partial<Record<string, readonly MillDeviceType[]>> = {
		"control-status.humidity": [MillDeviceType.WiFiSocket],
		"settings.additional_mode": [MillDeviceType.WiFiSocket],
		"settings.controller_type": [MillDeviceType.Panel, MillDeviceType.Storage],
		"settings.heating_level_percentage": [MillDeviceType.Oil],
		"settings.limited_heating_power": [MillDeviceType.Panel],
		"settings.pid_parameters.kp": [MillDeviceType.Panel],
		"settings.pid_parameters.ki": [MillDeviceType.Panel],
		"settings.pid_parameters.kd": [MillDeviceType.Panel],
		"settings.pid_parameters.kd_filter_N": [MillDeviceType.Panel],
		"settings.pid_parameters.windup_limit_percentage": [MillDeviceType.Panel],
	};
	private static readonly MAX_API_RESPONSE_SIZE = 1024 * 1024;
	/**
	 * Maximum number of concurrently pending state-change handlers per device.
	 * Prevents unbounded API mutex waiters (CWE-770).
	 */
	private static readonly MAX_PENDING_STATE_CHANGES = 10;
	private readonly apiMutex = new Mutex();
	private readonly apiTimeout: number;
	private readonly host: string;
	private readonly pollInterval1: number;
	private readonly pollInterval2: number;
	private readonly pollWhenOff: boolean;

	private apiConnected: boolean | undefined;
	private apiRequestsPaused = false;
	private deviceId: string | undefined;
	/** Firmware version from /status; a change triggers a new check of optional endpoints. */
	private firmwareVersion: string | undefined;
	private isUnloading = false;
	private isDisabled = false;
	private lastThermostatModeValue: string | undefined;
	/** Value of native.lastThermostatMode in the device object, to write it only when it changes. */
	private storedThermostatMode: string | undefined;
	private readonly showEnergyInDeviceManagerValue: boolean;
	private isInitialized = false;
	private isObjectsCreated = false;
	private modelName = "";
	private openWindowSettings: OpenWindowSettings | undefined;
	private pendingStateChanges = 0;
	private pidParameters: PidParameters | undefined;
	private pollingSuspended = false;
	private timezoneOffsetSupport = TimezoneOffsetSupport.Unknown;
	private writeQueueOverflowLogged = false;

	private discoveryRetryTimer: ioBroker.Timeout | undefined;
	private updateFastDataTimer: ioBroker.Timeout | undefined;
	private updateSlowDataTimer: ioBroker.Timeout | undefined;

	public readonly userDefinedName: string;

	/**
	 * Creates a Mill heater device instance with its configuration and callbacks.
	 *
	 * @param adapter - The ioBroker adapter instance.
	 * @param config - The device configuration.
	 * @param callbacks - Callbacks used to communicate with the adapter.
	 * @param apiTimeout - API request timeout in seconds.
	 * @param pollInterval1 - Fast polling interval in seconds.
	 * @param pollInterval2 - Slow polling interval in seconds.
	 */
	public constructor(
		private readonly adapter: ioBroker.Adapter,
		config: MillHeaterDeviceConfig,
		private readonly callbacks: MillHeaterDeviceCallbacks,
		apiTimeout: number,
		pollInterval1: number,
		pollInterval2: number,
	) {
		this.host = config.host.trim();
		//falling back to the host
		this.userDefinedName = config.userDefinedName?.trim() || this.host;
		this.pollWhenOff = config.pollWhenOff !== false;
		this.showEnergyInDeviceManagerValue = config.showEnergyInDeviceManager === true;
		this.apiTimeout = apiTimeout;
		this.pollInterval1 = pollInterval1;
		this.pollInterval2 = pollInterval2;
	}

	/** MAC-based device ID, once it has been identified. */
	public get id(): string | undefined {
		return this.deviceId;
	}

	/** Whether the device is currently unreachable, based on the last API connection result. */
	public get isUnreachable(): boolean {
		return this.apiConnected !== true;
	}

	/** Configured host, either an IP address or a hostname. */
	public get configuredHost(): string {
		return this.host;
	}

	/** Whether the Device Manager card should include the total energy line. */
	public get showEnergyInDeviceManager(): boolean {
		return this.showEnergyInDeviceManagerValue;
	}

	/**
	 * Last thermostat mode that was reported by or written to the device.
	 * Stored in native.lastThermostatMode of the device object, so it survives an adapter restart.
	 */
	public get lastThermostatMode(): string | undefined {
		return this.lastThermostatModeValue;
	}

	/** User defined display name. */
	public get name(): string {
		return this.userDefinedName;
	}

	/**
	 * Checks whether a channel is supported by this device type.
	 *
	 * @param channelId - Channel ID to check.
	 * @returns Whether the channel is supported.
	 */
	public isChannelSupported(channelId: string): boolean {
		const requiredType = MillHeaterDevice.DEVICE_CHANNEL_TYPES[channelId];
		return requiredType === undefined || detectDeviceType(this.modelName) === requiredType;
	}

	/**
	 * Checks whether a state is supported by the device model.
	 *
	 * @param stateId - State ID relative to the device root.
	 * @returns Whether the state is supported.
	 */
	public isStateSupported(stateId: string): boolean {
		const requiredTypes = MillHeaterDevice.DEVICE_STATE_TYPES[stateId];
		return requiredTypes === undefined || requiredTypes.includes(detectDeviceType(this.modelName));
	}

	/** Starts the device by reading its status before creating its object tree. */
	public async start(): Promise<void> {
		await this.tryInitialize();
	}

	/** Stops polling, pending discovery retries, API requests and resets connection status. */
	public async unload(): Promise<void> {
		this.isUnloading = true;
		this.stopPolling();

		if (this.discoveryRetryTimer !== undefined) {
			this.adapter.clearTimeout(this.discoveryRetryTimer);
			this.discoveryRetryTimer = undefined;
		}

		this.apiMutex.cancel();
		await this.apiMutex.waitForUnlock();
		if (this.deviceId) {
			try {
				const unreachable = true;
				await this.adapter.setState(`${this.deviceId}.info.unreachable`, unreachable, true);
				await this.adapter.setState(`${this.deviceId}.info.connection`, !unreachable, true);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.adapter.log.warn(
					`Could not set device offline during shutdown (${this.deviceId}): ${sanitizeLogMessage(message)}`,
				);
			}
		}
	}

	/**
	 * Handles a state change and routes write operations to this device.
	 * The state ID is relative to the device root.
	 *
	 * @param id - State ID relative to the device root.
	 * @param state - New state value and metadata.
	 * @returns A promise that resolves when the state change has been handled.
	 */
	public async handleStateChange(id: string, state: ioBroker.State): Promise<void> {
		if (this.isUnloading || this.isDisabled || state.ack !== false) {
			return;
		}

		if (this.pendingStateChanges >= MillHeaterDevice.MAX_PENDING_STATE_CHANGES) {
			if (!this.writeQueueOverflowLogged) {
				this.writeQueueOverflowLogged = true;
				this.adapter.log.warn(
					`Rejecting write to ${this.getStateId(id)}: too many pending state changes for ${this.userDefinedName}.`,
				);
			}
			// Under overload, skip the readback when the API mutex is busy.
			// The next regular poll will refresh the state instead.
			await this.restoreRejectedWrite(id, true);
			return;
		}

		this.pendingStateChanges++;

		try {
			if (!this.isStateSupported(id)) {
				this.adapter.log.warn(
					`Ignoring write to ${this.getStateId(id)}: not supported by ${detectDeviceType(this.modelName)} devices.`,
				);

				// Reset the unsupported state and acknowledge the write.
				await this.adapter.setState(this.getStateId(id), null, true);
				return;
			}

			switch (id) {
				case "control-status.operation_mode":
					if (typeof state.val === "string") {
						await this.setOperationMode(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "control-status.set_temperature":
					if (isValidNumber(state.val)) {
						await this.setTemperature(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.additional_mode":
					if (isValidNumber(state.val)) {
						await this.setAdditionalMode(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.child_lock":
					if (typeof state.val === "boolean") {
						await this.setChildLock(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.commercial_lock":
					if (typeof state.val === "boolean") {
						await this.setCommercialLock(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.controller_type":
					if (typeof state.val === "string") {
						await this.setControllerType(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.heating_level_percentage":
					if (isValidNumber(state.val)) {
						await this.setHeatingLevelPercentage(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.limited_heating_power":
					if (isValidNumber(state.val)) {
						await this.setLimitedHeatingPower(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.non_repeatable_timers.timers":
					if (typeof state.val === "string") {
						await this.setNonRepeatableTimers(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a JSON string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.predictive_heating_type":
					if (typeof state.val === "string") {
						await this.setPredictiveHeatingType(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.temperature_calibration_offset":
					if (isValidNumber(state.val)) {
						await this.setTemperatureCalibrationOffset(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.open_window.enabled":
					if (typeof state.val === "boolean") {
						await this.setOpenWindowSetting("enabled", state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.open_window.drop_temperature_threshold":
				case "settings.open_window.drop_time_range":
				case "settings.open_window.increase_temperature_threshold":
				case "settings.open_window.increase_time_range":
				case "settings.open_window.max_time":
					if (isValidNumber(state.val)) {
						const settingKey = id.substring("settings.open_window.".length) as OpenWindowSettingKey;
						await this.setOpenWindowSetting(settingKey, state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.pid_parameters.kp":
				case "settings.pid_parameters.ki":
				case "settings.pid_parameters.kd":
				case "settings.pid_parameters.kd_filter_N":
				case "settings.pid_parameters.windup_limit_percentage":
					if (isValidNumber(state.val)) {
						const parameterKey = id.substring("settings.pid_parameters.".length) as PidParameterKey;
						await this.setPidParameter(parameterKey, state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.temperature.comfort":
				case "settings.temperature.sleep":
				case "settings.temperature.away":
					if (isValidNumber(state.val)) {
						const key = id.slice("settings.temperature.".length) as TemperaturePresetKey;
						await this.setTemperaturePreset(key, state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.vacation_mode.reset":
					if (state.val === true) {
						try {
							await this.setVacationMode("reset");
						} finally {
							this.setStateChanged("settings.vacation_mode.reset", false);
						}
					} else {
						if (state.val !== false) {
							this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
						}
						this.setStateChanged(id, false);
					}
					break;
				case "settings.vacation_mode.period":
					if (typeof state.val === "string") {
						await this.setVacationMode(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a JSON string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "settings.weekly_program.timers":
					if (typeof state.val === "string") {
						await this.setWeeklyProgram(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a JSON string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "status.custom_name":
					if (typeof state.val === "string") {
						await this.setCustomName(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "system.cloud_communication":
					if (typeof state.val === "boolean") {
						await this.setCloudCommunication(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
						await this.restoreRejectedWrite(id);
					}
					break;
				case "system.reboot":
					if (state.val === true) {
						try {
							await this.setReboot();
						} finally {
							this.setStateChanged("system.reboot", false);
						}
					} else {
						if (state.val !== false) {
							this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
						}
						this.setStateChanged(id, false);
					}
					break;
				case "system.timezone_offset":
					if (isValidNumber(state.val)) {
						await this.setTimezoneOffset(state.val);
					} else {
						this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
						await this.restoreRejectedWrite(id);
					}
					break;

				default:
					this.adapter.log.debug(`Unsupported command for ${this.getStateId(id)}: ${String(state.val)}`);
					break;
			}
		} finally {
			this.pendingStateChanges--;

			if (this.pendingStateChanges === 0) {
				this.writeQueueOverflowLogged = false;
			}
		}
	}

	/**
	 * Pauses new API requests and waits for already queued or running requests to finish.
	 */
	public async pauseApiRequests(): Promise<void> {
		this.apiRequestsPaused = true;

		// Wait until all API requests queued before the pause have finished.
		await this.apiMutex.runExclusive(() => undefined);
	}

	/**
	 * Resumes API requests after the device identity change is complete.
	 */
	public resumeApiRequests(): void {
		this.apiRequestsPaused = false;
	}

	/**
	 * Reads the current device value after a rejected write so an unaccepted value does not remain in ioBroker.
	 *
	 * When the write queue is full, the readback is skipped if another API request is already running.
	 * The next regular poll then refreshes the state without adding another request to the mutex queue.
	 *
	 * @param id - State ID relative to the device root.
	 * @param skipIfBusy - Skip the readback when the API mutex is busy.
	 */
	private async restoreRejectedWrite(id: string, skipIfBusy = false): Promise<void> {
		if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
			return;
		}

		try {
			switch (id) {
				case "control-status.operation_mode":
				case "control-status.set_temperature":
					await this.getControlStatus(skipIfBusy);
					return;
				case "settings.additional_mode":
					await this.getAdditionalMode(skipIfBusy);
					return;
				case "settings.child_lock":
					await this.getChildLock(skipIfBusy);
					return;
				case "settings.commercial_lock":
					await this.getCommercialLock(skipIfBusy);
					return;
				case "settings.controller_type":
					await this.getControllerType(skipIfBusy);
					return;
				case "settings.heating_level_percentage":
					await this.getHeatingLevelPercentage(skipIfBusy);
					return;
				case "settings.limited_heating_power":
					await this.getLimitedHeatingPower(skipIfBusy);
					return;
				case "settings.non_repeatable_timers.timers":
					await this.getNonRepeatableTimers(skipIfBusy);
					return;
				case "settings.predictive_heating_type":
					await this.getPredictiveHeatingType(skipIfBusy);
					return;
				case "settings.temperature_calibration_offset":
					await this.getTemperatureCalibrationOffset(skipIfBusy);
					return;
				case "settings.temperature.comfort":
					await this.getTemperaturePreset("comfort", skipIfBusy);
					return;
				case "settings.temperature.sleep":
					await this.getTemperaturePreset("sleep", skipIfBusy);
					return;
				case "settings.temperature.away":
					await this.getTemperaturePreset("away", skipIfBusy);
					return;
				case "settings.vacation_mode.period":
					await this.getVacationMode(skipIfBusy);
					return;
				case "settings.weekly_program.timers":
					await this.getWeeklyProgram(skipIfBusy);
					return;
				case "system.cloud_communication":
					await this.getCloudCommunication(skipIfBusy);
					return;
				case "system.timezone_offset": {
					const endpointUnavailable =
						this.timezoneOffsetSupport === TimezoneOffsetSupport.Missing ||
						this.timezoneOffsetSupport === TimezoneOffsetSupport.Broken;
					// A skipped read must not be mistaken for an unsupported endpoint.
					if (skipIfBusy && !endpointUnavailable && this.apiMutex.isLocked()) {
						return;
					}
					await this.getTimezoneOffset(skipIfBusy);
					if (this.timezoneOffsetSupport !== TimezoneOffsetSupport.Supported) {
						this.setStateChanged(id, null);
					}
					return;
				}
				case "status.custom_name": {
					const status = await this.getStatus(skipIfBusy);
					if (status) {
						this.writeStatus(status);
					}
					return;
				}
				case "settings.vacation_mode.reset":
				case "system.reboot":
					this.setStateChanged(id, false);
					return;
				default:
					if (id.startsWith("settings.open_window.")) {
						await this.getOpenWindow(skipIfBusy);
					} else if (id.startsWith("settings.pid_parameters.")) {
						await this.getPidParameters(skipIfBusy);
					}
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.adapter.log.warn(
				`Could not restore rejected state ${this.getStateId(id)}: ${sanitizeLogMessage(message)}`,
			);
		}
	}
	private getStateId(id: string): string {
		if (!this.deviceId) {
			throw new Error("Cannot access a device state before the device has been identified.");
		}
		return `${this.deviceId}.${id}`;
	}

	private setStateChanged(id: string, value: ioBroker.StateValue): void {
		if (!this.deviceId || this.isUnloading) {
			return;
		}
		const stateId = `${this.deviceId}.${id}`;
		this.adapter.setStateChanged(stateId, value, true, error => {
			if (error) {
				this.adapter.log.warn(`Failed to update state ${stateId}: ${sanitizeLogMessage(error.message)}`);
			}
		});
	}

	private async tryInitialize(): Promise<void> {
		if (this.isUnloading || this.isDisabled || this.isInitialized) {
			return;
		}

		try {
			const status = await this.getStatus();
			if (!status || !(await this.processStatus(status))) {
				this.scheduleDiscoveryRetry();
				return;
			}

			await this.updateFastData();
			await this.updateSlowData();
			this.isInitialized = true;
			this.startPolling();
			this.adapter.log.info(
				`Mill device ${this.userDefinedName} (${this.deviceId}) initialized at ${this.host}.`,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.adapter.log.error(
				`Device initialization failed for ${this.userDefinedName} (${this.host}): ${sanitizeLogMessage(message)}`,
			);
			this.scheduleDiscoveryRetry();
		}
	}

	private scheduleDiscoveryRetry(): void {
		if (this.isUnloading || this.isDisabled || this.isInitialized || this.discoveryRetryTimer !== undefined) {
			return;
		}

		this.discoveryRetryTimer = this.adapter.setTimeout(() => {
			this.discoveryRetryTimer = undefined;
			void this.tryInitialize().catch(error => {
				this.adapter.log.error(
					`Device initialization failed for ${this.host}: ${error instanceof Error ? error.message : String(error)}`,
				);
				this.scheduleDiscoveryRetry();
			});
		}, this.pollInterval1 * 1000);
	}

	private async acceptMacAddress(macAddress: string): Promise<boolean> {
		const newDeviceId = normalizeMacAddress(macAddress);
		if (!newDeviceId) {
			this.adapter.log.warn(`Invalid MAC address reported by ${this.host}: ${sanitizeLogMessage(macAddress)}`);
			// An already initialized device keeps its identity until a valid replacement MAC is reported.
			return this.isObjectsCreated && this.deviceId !== undefined;
		}

		if (this.deviceId === newDeviceId && this.isObjectsCreated) {
			return true;
		}

		const previousDeviceId = this.deviceId;
		const identityChanged = previousDeviceId !== undefined && previousDeviceId !== newDeviceId;

		try {
			const accepted = await this.callbacks.onIdentified(this, newDeviceId, previousDeviceId);
			if (!accepted) {
				this.disable(
					`MAC address ${sanitizeLogMessage(macAddress)} is already assigned to another configured device.`,
				);
				return false;
			}

			// Discard cached settings belonging to the previous physical device.
			if (identityChanged) {
				this.openWindowSettings = undefined;
				this.pidParameters = undefined;
			}

			this.deviceId = newDeviceId;
			// The new MAC needs its own object tree, which is only considered created after successful setup.
			this.isObjectsCreated = false;
			await this.callbacks.createObjects(this);
			await this.loadThermostatMode();
			this.isObjectsCreated = true;

			this.adapter.log.info(
				identityChanged
					? `Mill device at ${this.host} changed MAC address: ${previousDeviceId} -> ${newDeviceId}.`
					: `Mill device ${this.userDefinedName} identified with MAC address ${sanitizeLogMessage(macAddress)}.`,
			);
			return true;
		} finally {
			// onIdentified() pauses requests for a MAC change. Always release that pause,
			// including when registration, object creation or loading the saved mode fails.
			if (identityChanged) {
				this.resumeApiRequests();
			}
		}
	}

	private disable(reason: string): void {
		this.isDisabled = true;
		this.stopPolling();
		this.reportPower({ power: undefined, failed: true });
		if (this.apiConnected !== false) {
			this.updateApiConnectionState(false);
		}
		this.adapter.log.error(`Mill device ${this.userDefinedName} (${this.host}) disabled: ${reason}`);
	}

	private updateInfoStates(): void {
		if (!this.deviceId) {
			return;
		}

		const values: Array<[string, ioBroker.StateValue | undefined]> = [
			["info.name", this.userDefinedName],
			["info.host", this.host],
			["info.deviceType", this.modelName ? detectDeviceType(this.modelName) : undefined],
		];

		for (const [id, value] of values) {
			if (value !== undefined) {
				this.setStateChanged(id, value);
			}
		}
	}

	private updateApiConnectionState(connected: boolean, path?: string, error?: Error): void {
		// Prevent late API responses from re-enabling a disabled or unloading device.
		if (connected && (this.isDisabled || this.isUnloading)) {
			return;
		}
		const previousState = this.apiConnected;
		const unreachable = !connected;

		// The legacy reachable state is always derived from the official unreachable state.
		this.setStateChanged("info.unreachable", unreachable);
		this.setStateChanged("info.connection", !unreachable);

		if (previousState === connected) {
			if (!connected && error) {
				this.adapter.log.debug(
					`Mill API request${path ? ` for ${path}` : ""} at ${this.host} failed: ${sanitizeLogMessage(String(error.message))}`,
				);
			}
			return;
		}

		this.apiConnected = connected;
		this.callbacks.onConnectionChanged(this);

		if (connected) {
			this.adapter.log.info(
				previousState === false
					? `Mill device ${this.userDefinedName} connection restored.`
					: `HTTP connection established with ${this.userDefinedName}.`,
			);
			return;
		}

		const reason = error ? `${path ? `${path}: ` : ""}${error.message}` : "Unknown error";
		this.adapter.log.warn(
			`${previousState === true ? "Mill device connection lost" : "Mill device is not reachable"} (${this.userDefinedName}, ${this.host}): ${sanitizeLogMessage(reason)}`,
		);
	}

	/**
	 * Reads the "status" field of a response body, if the body is a JSON object.
	 *
	 * @param body - Raw response body
	 * @returns Status text, undefined if there is none
	 */
	private static readApiStatus(body: string): string | undefined {
		try {
			const parsed: unknown = JSON.parse(body);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const status = (parsed as Record<string, unknown>).status;
				return typeof status === "string" ? status : undefined;
			}
		} catch {
			// not JSON, e.g. "Nothing matches the given URI"
		}
		return undefined;
	}

	/**
	 * normal api request
	 * uses a Mutex
	 *
	 * @param path API endpoint.
	 * @param skipIfBusy GET request is skippable.
	 * @param method HTTP method.
	 * @param body JSON request body.
	 * @param allowEmptyResponse Whether an empty response is considered valid.
	 * @param failure Marks an optional endpoint: failures are filled in here, logged at debug level only and
	 *  never change the connection state of the device.
	 */
	private async callApi(
		path: string,
		skipIfBusy = false,
		method: "GET" | "POST" = "GET",
		body?: unknown,
		allowEmptyResponse = false,
		failure?: ApiFailure,
	): Promise<Record<string, unknown> | undefined> {
		if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
			return undefined;
		}
		if (skipIfBusy && method !== "GET") {
			throw new Error("The skip option is only supported for GET requests.");
		}

		try {
			const executeRequest = (): Promise<Record<string, unknown> | undefined> => {
				if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
					return Promise.resolve(undefined);
				}
				return this.performApiRequest(path, method, body, allowEmptyResponse, failure);
			};
			const result = skipIfBusy
				? await tryAcquire(this.apiMutex).runExclusive(executeRequest)
				: await this.apiMutex.runExclusive(executeRequest);
			this.adapter.log.debug(
				`API response for ${this.host} "${path}": ${sanitizeLogMessage(String(JSON.stringify(result)))}`,
			);
			return result;
		} catch (error) {
			if (error === E_ALREADY_LOCKED) {
				this.adapter.log.debug(
					`Skipping API request ${method} ${path} for ${this.host}: another request is running.`,
				);
				return undefined;
			}
			// isUnloading may change while an asynchronous request is running.
			/* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition */
			if (error === E_CANCELED && this.isUnloading) {
				this.adapter.log.debug(`Canceled API request ${method} ${path} for ${this.host} during shutdown.`);
				return undefined;
			}
			this.adapter.log.error(
				`Error executing API request ${method} ${path} for ${this.host}: ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		}
	}

	private async performApiRequest(
		path: string,
		method: "GET" | "POST" = "GET",
		body?: unknown,
		allowEmptyResponse = false,
		failure?: ApiFailure,
	): Promise<Record<string, unknown> | undefined> {
		// Optional endpoints report their failures to the caller instead of logging them as errors.
		const logFailure = (message: string): void => {
			if (failure) {
				this.adapter.log.debug(message);
			} else {
				this.adapter.log.error(message);
			}
		};
		const url = `http://${this.host}${path}`;
		const headers: http.OutgoingHttpHeaders = {};
		const jsonBody = body !== undefined ? JSON.stringify(body) : undefined;
		if (jsonBody !== undefined) {
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = Buffer.byteLength(jsonBody);
		}

		this.adapter.log.debug(
			`Request: ${method} ${url}, Header: ${JSON.stringify(headers)}, Request body: ${jsonBody}`,
		);

		return new Promise(resolve => {
			let settled = false;
			let responseReceived = false;

			const request = http.request(url, { method, headers });

			const totalTimeout = this.adapter.setTimeout(() => {
				request.destroy(new Error(`Total timeout calling ${path}.`));
			}, this.apiTimeout * 1000);

			const finish = (result: Record<string, unknown> | undefined): void => {
				if (settled) {
					return;
				}
				settled = true;
				this.adapter.clearTimeout(totalTimeout);
				resolve(result);
			};

			const handleRequestError = (error: Error): void => {
				if (settled) {
					return;
				}
				if (failure) {
					// A failing optional endpoint must never mark the device as offline.
					failure.networkError = error.message;
					this.adapter.log.debug(
						`Optional Mill API request ${path} at ${this.host} failed: ${sanitizeLogMessage(error.message)}`,
					);
				} else {
					this.updateApiConnectionState(false, path, error);
				}
				finish(undefined);
			};

			request.on("response", response => {
				responseReceived = true;

				let data = "";
				const decoder = new StringDecoder("utf8");
				let receivedBytes = 0;

				response.on("data", chunk => {
					receivedBytes += chunk.length;
					// CWE-770 - Allocation of Resources Without Limits
					if (receivedBytes > MillHeaterDevice.MAX_API_RESPONSE_SIZE) {
						response.destroy(
							new Error(
								`API response from ${path} exceeds the maximum size of ${MillHeaterDevice.MAX_API_RESPONSE_SIZE} bytes.`,
							),
						);
						return;
					}
					data += decoder.write(chunk);
				});

				response.on("error", handleRequestError);

				// Handle prematurely closed or incomplete HTTP responses.
				response.on("close", () => {
					if (!settled && !response.complete) {
						handleRequestError(new Error(`Incomplete HTTP response for ${path}.`));
					}
				});

				response.on("end", () => {
					if (settled) {
						return;
					}
					data += decoder.end();
					const statusCode = response.statusCode;
					this.adapter.log.debug(`HTTP status for ${path} at ${this.host}: ${statusCode ?? "undefined"}`);

					// A /status response only confirms a Mill device connection after its
					// model and MAC address have been validated and accepted in processStatus().
					if (path !== "/status" && this.deviceId && this.isObjectsCreated) {
						// For identified devices, an HTTP response confirms API reachability.
						this.updateApiConnectionState(true);
					}

					if (statusCode === undefined || statusCode < 200 || statusCode >= 300) {
						if (failure) {
							failure.httpStatus = statusCode;
							failure.apiStatus = MillHeaterDevice.readApiStatus(data);
						}
						logFailure(
							`Mill API request failed for ${path} at ${this.host}: HTTP ${statusCode ?? "unknown"}.`,
						);
						if (data.trim()) {
							logFailure(`Mill API response from ${this.host}: ${sanitizeLogMessage(data)}`);
						}
						finish(undefined);
						return;
					}

					if (!data.trim()) {
						if (allowEmptyResponse) {
							finish({ status: "ok" });
							return;
						}

						this.adapter.log.error(`Empty response from ${path} at ${this.host}.`);
						finish(undefined);
						return;
					}

					try {
						const parsed: unknown = JSON.parse(data);
						if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
							this.adapter.log.error(
								`Invalid API response from ${path} at ${this.host}: response is not an object.`,
							);
							finish(undefined);
							return;
						}

						const dataRecord = parsed as Record<string, unknown>;
						if (dataRecord.status !== "ok") {
							if (failure) {
								failure.apiStatus = String(dataRecord.status);
							}
							logFailure(
								`Mill API rejected request to ${path} at ${this.host}: status=${sanitizeLogMessage(String(dataRecord.status))}.`,
							);
							finish(undefined);
							return;
						}

						finish(dataRecord);
					} catch (error) {
						this.adapter.log.error(
							`Invalid JSON response from ${path} at ${this.host}: ${sanitizeLogMessage(error instanceof Error ? error.message : String(error))}`,
						);
						finish(undefined);
					}
				});
			});

			// Reject unexpected HTTP protocol upgrades (e.g. HTTP 101).
			request.on("upgrade", (response, socket) => {
				handleRequestError(new Error(`Unexpected HTTP ${response.statusCode} protocol upgrade for ${path}.`));
				socket.destroy();
			});

			request.on("error", handleRequestError);

			// Handle premature connection closure before receiving an HTTP response.
			request.on("close", () => {
				if (!settled && !responseReceived) {
					handleRequestError(new Error(`Connection closed before response for ${path}.`));
				}
			});

			request.setTimeout(this.apiTimeout * 1000, () => {
				request.destroy(new Error(`Timeout calling ${path}.`));
			});

			if (jsonBody !== undefined) {
				request.write(jsonBody);
			}
			request.end();
		});
	}

	private async getStatus(skipIfBusy = false): Promise<HeaterStatus | undefined> {
		this.adapter.log.debug(`getStatus started for ${this.host}.`);
		const data = await this.callApi("/status", skipIfBusy);
		if (!data) {
			return undefined;
		}

		return {
			modelName: typeof data.name === "string" && data.name.trim() ? data.name.trim() : undefined,
			customName: typeof data.custom_name === "string" ? data.custom_name : undefined,
			version: typeof data.version === "string" ? data.version : undefined,
			operationKey: typeof data.operation_key === "string" ? data.operation_key : undefined,
			macAddress:
				typeof data.mac_address === "string" && data.mac_address.trim() !== ""
					? data.mac_address.trim()
					: undefined,
		};
	}

	/**
	 * Processes a status response after validating its model name and MAC address.
	 * Registers the device and updates its status and information states.
	 *
	 * @param status - Status response returned by the Mill API.
	 * @returns Whether the status response was successfully processed.
	 */
	private async processStatus(status: HeaterStatus): Promise<boolean> {
		if (!status.modelName || !status.macAddress || !normalizeMacAddress(status.macAddress)) {
			this.adapter.log.debug(
				`Mill status response from ${this.host} does not contain a valid model name and MAC address; initialization will be retried.`,
			);
			return false;
		}

		this.modelName = status.modelName;
		const accepted = await this.acceptMacAddress(status.macAddress);
		if (!accepted || !this.deviceId || !this.isObjectsCreated) {
			return false;
		}

		this.writeStatus(status);
		this.updateFirmwareVersion(status.version);
		this.updateInfoStates();
		// The device is now identified, its MAC is uniquely assigned, and its object tree exists.
		this.updateApiConnectionState(true);
		return true;
	}

	/**
	 * Remembers the firmware version. After a firmware change, optional endpoints that were switched off
	 * for the previous firmware are checked again.
	 *
	 * @param version - Firmware version from /status
	 */
	private updateFirmwareVersion(version: string | undefined): void {
		if (version === undefined || version === this.firmwareVersion) {
			return;
		}
		const previousVersion = this.firmwareVersion;
		this.firmwareVersion = version;
		if (previousVersion !== undefined && this.timezoneOffsetSupport !== TimezoneOffsetSupport.Unknown) {
			if (this.timezoneOffsetSupport !== TimezoneOffsetSupport.Supported) {
				this.adapter.log.info(
					`Firmware of ${this.userDefinedName} changed from ${sanitizeLogMessage(previousVersion)} to ${sanitizeLogMessage(version)}; checking the time-zone offset again.`,
				);
			}
			this.timezoneOffsetSupport = TimezoneOffsetSupport.Unknown;
		}
	}

	private writeStatus(status: HeaterStatus): void {
		const values: Array<[string, ioBroker.StateValue | undefined]> = [
			["status.name", status.modelName],
			["status.custom_name", status.customName],
			["status.version", status.version],
			["status.operation_key", status.operationKey],
			["status.mac_address", status.macAddress],
		];

		for (const [id, value] of values) {
			if (value !== undefined) {
				this.setStateChanged(id, value);
			}
		}
	}

	private async updateFastData(isPolling = false): Promise<void> {
		try {
			if (!this.modelName) {
				const status = await this.getStatus(isPolling);
				if (status) {
					await this.processStatus(status);
				}
			}
			await this.getControlStatus(isPolling);
			// Stop the current update cycle if polling was suspended because the device has operation mode Off.
			if (this.pollingSuspended) {
				return;
			}
			switch (detectDeviceType(this.modelName)) {
				case MillDeviceType.Oil:
					await this.getHeatingLevelPercentage(isPolling);
					break;
				case MillDeviceType.Panel:
					await this.getLimitedHeatingPower(isPolling);
					break;
				case MillDeviceType.WiFiSocket:
					await this.getAdditionalMode(isPolling);
					break;
				case MillDeviceType.Convection:
				case MillDeviceType.Storage:
				case MillDeviceType.Unknown:
					break;
			}
		} finally {
			if (isPolling && !this.isUnloading && !this.isDisabled && !this.pollingSuspended) {
				this.scheduleFastPolling();
			}
		}
	}

	private async updateSlowData(isPolling = false): Promise<void> {
		try {
			const status = await this.getStatus(isPolling);
			if (status) {
				await this.processStatus(status);
			}
			await this.getChildLock(isPolling);
			await this.getCloudCommunication(isPolling);
			await this.getCommercialLock(isPolling);
			await this.getNonRepeatableTimers(isPolling);
			await this.getOpenWindow(isPolling);
			await this.getPredictiveHeatingType(isPolling);
			await this.getTemperatureCalibrationOffset(isPolling);
			await this.getTemperaturePresets(isPolling);
			await this.getTimezoneOffset(isPolling);
			await this.getVacationMode(isPolling);
			await this.getWeeklyProgram(isPolling);

			switch (detectDeviceType(this.modelName)) {
				case MillDeviceType.Panel:
					await this.getPidParameters(isPolling);
					await this.getControllerType(isPolling);
					break;
				case MillDeviceType.Storage:
					await this.getControllerType(isPolling);
					break;
				case MillDeviceType.Convection:
				case MillDeviceType.Oil:
				case MillDeviceType.WiFiSocket:
				case MillDeviceType.Unknown:
					break;
			}
		} finally {
			if (isPolling && !this.isUnloading && !this.isDisabled && !this.pollingSuspended) {
				this.scheduleSlowPolling();
			}
		}
	}

	private startPolling(): void {
		if (this.isUnloading || this.isDisabled || this.pollingSuspended || !this.isInitialized) {
			return;
		}
		this.stopPolling();
		this.scheduleFastPolling();
		this.scheduleSlowPolling();
		this.adapter.log.debug(`Polling started for ${this.userDefinedName} (${this.deviceId}).`);
	}

	private stopPolling(): void {
		if (this.updateFastDataTimer !== undefined) {
			this.adapter.clearTimeout(this.updateFastDataTimer);
			this.updateFastDataTimer = undefined;
		}
		if (this.updateSlowDataTimer !== undefined) {
			this.adapter.clearTimeout(this.updateSlowDataTimer);
			this.updateSlowDataTimer = undefined;
		}
	}

	private scheduleFastPolling(): void {
		if (this.isUnloading || this.isDisabled || this.pollingSuspended || this.updateFastDataTimer !== undefined) {
			return;
		}
		this.updateFastDataTimer = this.adapter.setTimeout(() => {
			this.updateFastDataTimer = undefined;
			void this.updateFastData(true).catch(error => {
				this.adapter.log.error(
					`Fast update failed for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}, this.pollInterval1 * 1000);
	}

	private scheduleSlowPolling(): void {
		if (this.isUnloading || this.isDisabled || this.pollingSuspended || this.updateSlowDataTimer !== undefined) {
			return;
		}
		this.updateSlowDataTimer = this.adapter.setTimeout(() => {
			this.updateSlowDataTimer = undefined;
			void this.updateSlowData(true).catch(error => {
				this.adapter.log.error(
					`Slow update failed for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}, this.pollInterval2 * 1000);
	}

	private handleOperationModeForPolling(operationMode: string): void {
		if (this.pollWhenOff) {
			return;
		}

		if (operationMode === "Off") {
			if (!this.pollingSuspended) {
				this.pollingSuspended = true;
				this.stopPolling();
				this.adapter.log.info(`Polling suspended for ${this.userDefinedName}: operation mode is Off.`);
			}
			return;
		}

		if (this.pollingSuspended) {
			this.pollingSuspended = false;
			this.adapter.log.info(`Polling resumed for ${this.userDefinedName}: operation mode is no longer Off.`);
			this.startPolling();
		}
	}

	private async getChildLock(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getChildLock started for ${this.host}.`);
		const data = await this.callApi("/child-lock", skipIfBusy);
		if (!data) {
			return;
		}

		if (typeof data.value === "boolean") {
			this.setStateChanged("settings.child_lock", data.value);
		} else {
			this.adapter.log.debug(`Child lock not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	/**
	 * Reads whether the heater is allowed to communicate with the cloud.
	 *
	 * @param skipIfBusy - Skip the request if another API request is running.
	 */
	private async getCloudCommunication(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getCloudCommunication started for ${this.host}.`);
		const data = await this.callApi("/cloud-communication", skipIfBusy);
		if (!data) {
			return;
		}
		if (typeof data.value === "boolean") {
			this.setStateChanged("system.cloud_communication", data.value);
		} else {
			this.adapter.log.debug(`Cloud communication not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	private async getCommercialLock(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getCommercialLock started for ${this.host}.`);
		const data = await this.callApi("/commercial-lock", skipIfBusy);
		if (!data) {
			return;
		}

		if (typeof data.value === "boolean") {
			this.setStateChanged("settings.commercial_lock", data.value);
		} else {
			this.adapter.log.debug(`Commercial lock not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	/**
	 * Reads the current regulator controller type from the Mill API.
	 *
	 * @param skipIfBusy - Skip the request if another API request is running.
	 */
	private async getControllerType(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getControllerType started for ${this.host}.`);
		const data = await this.callApi("/controller-type", skipIfBusy);
		if (!data) {
			return;
		}

		if (data.regulator_type === "pid" || data.regulator_type === "hysteresis_or_slow_pid") {
			this.setStateChanged("settings.controller_type", data.regulator_type);
		} else {
			this.adapter.log.debug(`Controller type not updated for ${this.host}: invalid or missing API value.`);
		}
	}
	private async getControlStatus(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getControlStatus started for ${this.host}.`);
		// A poll skipped because of another running request says nothing about the power.
		const skipped = skipIfBusy && this.apiMutex.isLocked();
		const data = await this.callApi("/control-status", skipIfBusy);
		if (!data) {
			if (!skipped) {
				this.reportPower({ power: undefined, failed: true });
			}
			return;
		}

		if (this.isStateSupported("control-status.humidity")) {
			const humidity = isValidNumber(data.humidity, { min: 0, max: 100 })
				? Math.round(data.humidity * 10) / 10
				: undefined;

			if (humidity !== undefined) {
				this.setStateChanged("control-status.humidity", humidity);
			} else {
				this.adapter.log.debug(
					`control-status.humidity not updated for ${this.host}: invalid or missing API value.`,
				);
			}
		}

		const ambientTemperature = isValidNumber(data.ambient_temperature)
			? Math.round(data.ambient_temperature * 10) / 10
			: undefined;
		const connectedToCloud = typeof data.connected_to_cloud === "boolean" ? data.connected_to_cloud : undefined;
		const controlSignal = isValidNumber(data.control_signal) ? data.control_signal : undefined;
		const currentPower = isValidNumber(data.current_power) ? data.current_power : undefined;
		const lockActive = typeof data.lock_active === "string" ? data.lock_active : undefined;
		const openWindowActiveNow =
			typeof data.open_window_active_now === "string" ? data.open_window_active_now : undefined;
		const operationMode =
			typeof data.operation_mode === "string" ? data.operation_mode.replace(/^OFF$/i, "Off") : undefined;
		const rawAmbientTemperature = isValidNumber(data.raw_ambient_temperature)
			? Math.round(data.raw_ambient_temperature * 10) / 10
			: undefined;
		const setTemperature = isValidNumber(data.set_temperature) ? data.set_temperature : undefined;
		const switchedOn = typeof data.switched_on === "boolean" ? data.switched_on : undefined;

		const values: Array<[string, ioBroker.StateValue | undefined]> = [
			["control-status.ambient_temperature", ambientTemperature],
			["control-status.connected_to_cloud", connectedToCloud],
			["control-status.control_signal", controlSignal],
			["control-status.current_power", currentPower],
			["control-status.lock_active", lockActive],
			["control-status.open_window_active_now", openWindowActiveNow],
			["control-status.operation_mode", operationMode],
			["control-status.raw_ambient_temperature", rawAmbientTemperature],
			["control-status.set_temperature", setTemperature],
			["control-status.switched_on", switchedOn],
		];

		for (const [id, value] of values) {
			if (value !== undefined) {
				this.setStateChanged(id, value);
			} else {
				this.adapter.log.debug(`${id} not updated for ${this.host}: invalid or missing API value.`);
			}
		}

		if (operationMode !== undefined) {
			this.rememberThermostatMode(operationMode);
			this.handleOperationModeForPolling(operationMode);
		}
		this.reportPower({ power: currentPower, suspended: this.pollingSuspended });

		this.adapter.log.debug(`Control status response processed for ${this.host}.`);
	}

	/**
	 * Forwards the unmodified Mill power result to the adapter-level consumer.
	 *
	 * @param report - Raw power result from the latest Mill control-status poll.
	 */
	private reportPower(report: MillPowerReport): void {
		if (!this.isUnloading) {
			this.callbacks.onPowerReported?.(this, report);
		}
	}

	/**
	 * Reads the non-repeatable timers and updates their active flag and JSON representation.
	 *
	 * @param skipIfBusy Skip the request when another API request is running.
	 */
	private async getNonRepeatableTimers(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getNonRepeatableTimers started for ${this.host}.`);
		const data = await this.callApi("/non-repeatable-timers", skipIfBusy);
		if (!data) {
			return;
		}

		if (typeof data.active === "boolean") {
			this.setStateChanged("settings.non_repeatable_timers.active", data.active);
		} else {
			this.adapter.log.debug(
				`Non-repeatable timers active flag not updated for ${this.host}: invalid or missing API value.`,
			);
		}

		const timers = this.formatNonRepeatableTimers(data.non_repeatable_timers);
		if (timers !== undefined) {
			this.setStateChanged("settings.non_repeatable_timers.timers", timers);
		}
	}

	/**
	 * Validates and converts Mill non-repeatable timers to local date/time JSON.
	 *
	 * Uses the local timezone of the ioBroker host, independently of the
	 * time-zone offset configured on the Mill device.
	 *
	 * @param value - Raw non-repeatable timers field from the Mill API response.
	 * @returns JSON string, or undefined when the response is invalid.
	 */
	private formatNonRepeatableTimers(value: unknown): string | undefined {
		if (!Array.isArray(value) || value.length > 84) {
			this.adapter.log.debug(
				`Non-repeatable timers not updated for ${this.host}: invalid timer list or more than 84 entries.`,
			);
			return undefined;
		}

		const formattedTimers: Array<{ time: string; type: string }> = [];
		const usedTimestamps = new Set<number>();

		for (const entry of value) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				this.adapter.log.debug(`Non-repeatable timers not updated for ${this.host}: invalid timer entry.`);
				return undefined;
			}

			const timer = entry as Record<string, unknown>;
			const name = timer.name;
			const timestamp = timer.timestamp;

			if (
				typeof name !== "string" ||
				!NON_REPEATABLE_TIMER_TYPES.has(name) ||
				typeof timestamp !== "number" ||
				!Number.isSafeInteger(timestamp) ||
				timestamp < 0
			) {
				this.adapter.log.debug(`Non-repeatable timers not updated for ${this.host}: invalid timer values.`);
				return undefined;
			}

			if (usedTimestamps.has(timestamp)) {
				this.adapter.log.debug(`Non-repeatable timers not updated for ${this.host}: duplicate timestamp.`);
				return undefined;
			}
			usedTimestamps.add(timestamp);

			const time = formatTimestamp(timestamp, "minutes");
			if (time === undefined) {
				this.adapter.log.debug(
					`Non-repeatable timers not updated for ${this.host}: timestamp conversion failed.`,
				);
				return undefined;
			}

			formattedTimers.push({ time, type: name });
		}

		return JSON.stringify(formattedTimers);
	}

	private async getOpenWindow(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getOpenWindow started for ${this.host}.`);
		const data = await this.callApi("/open-window", skipIfBusy);
		if (!data) {
			return;
		}

		const dropTemperatureThreshold = isValidNumber(data.drop_temperature_threshold)
			? data.drop_temperature_threshold
			: undefined;
		const dropTimeRange = isValidNumber(data.drop_time_range, { integer: true }) ? data.drop_time_range : undefined;
		const increaseTemperatureThreshold = isValidNumber(data.increase_temperature_threshold, { integer: true })
			? data.increase_temperature_threshold
			: undefined;
		const increaseTimeRange = isValidNumber(data.increase_time_range) ? data.increase_time_range : undefined;
		const maxTime = isValidNumber(data.max_time) ? data.max_time : undefined;

		if (
			typeof data.enabled !== "boolean" ||
			dropTemperatureThreshold === undefined ||
			dropTimeRange === undefined ||
			increaseTemperatureThreshold === undefined ||
			increaseTimeRange === undefined ||
			maxTime === undefined
		) {
			this.adapter.log.debug(`Open window settings not updated for ${this.host}: invalid or missing API values.`);
			return;
		}

		const settings: OpenWindowSettings = {
			enabled: data.enabled,
			drop_temperature_threshold: dropTemperatureThreshold,
			drop_time_range: dropTimeRange,
			increase_temperature_threshold: increaseTemperatureThreshold,
			increase_time_range: increaseTimeRange,
			max_time: maxTime,
		};

		this.openWindowSettings = settings;

		const values: Array<[string, ioBroker.StateValue | undefined]> = [
			["settings.open_window.enabled", settings.enabled],
			["settings.open_window.drop_temperature_threshold", settings.drop_temperature_threshold],
			["settings.open_window.drop_time_range", settings.drop_time_range],
			["settings.open_window.increase_temperature_threshold", settings.increase_temperature_threshold],
			["settings.open_window.increase_time_range", settings.increase_time_range],
			["settings.open_window.max_time", settings.max_time],
		];

		for (const [id, value] of values) {
			if (value !== undefined) {
				this.setStateChanged(id, value);
			} else {
				this.adapter.log.debug(`${id} not updated for ${this.host}: invalid or missing API value.`);
			}
		}

		this.adapter.log.debug(`Open window settings response processed for ${this.host}.`);
	}

	private async getPidParameters(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getPidParameters started for ${this.host}.`);
		const data = await this.callApi("/pid-parameters", skipIfBusy);
		if (!data) {
			return;
		}

		const kp = isValidNumber(data.kp) ? data.kp : undefined;
		const ki = isValidNumber(data.ki) ? data.ki : undefined;
		const kd = isValidNumber(data.kd) ? data.kd : undefined;
		const kdFilterN = isValidNumber(data.kd_filter_N) ? data.kd_filter_N : undefined;
		const windupLimitPercentage = isValidNumber(data.windup_limit_percentage, { min: 0, max: 100 })
			? data.windup_limit_percentage
			: undefined;

		if (
			kp === undefined ||
			ki === undefined ||
			kd === undefined ||
			kdFilterN === undefined ||
			windupLimitPercentage === undefined
		) {
			this.adapter.log.debug(`PID parameters not updated for ${this.host}: invalid or missing API values.`);
			return;
		}

		const parameters: PidParameters = {
			kp,
			ki,
			kd,
			kd_filter_N: kdFilterN,
			windup_limit_percentage: windupLimitPercentage,
		};

		this.pidParameters = parameters;

		const values: Array<[string, ioBroker.StateValue | undefined]> = [
			["settings.pid_parameters.kp", parameters.kp],
			["settings.pid_parameters.ki", parameters.ki],
			["settings.pid_parameters.kd", parameters.kd],
			["settings.pid_parameters.kd_filter_N", parameters.kd_filter_N],
			["settings.pid_parameters.windup_limit_percentage", parameters.windup_limit_percentage],
		];

		for (const [id, value] of values) {
			if (value !== undefined) {
				this.setStateChanged(id, value);
			} else {
				this.adapter.log.debug(`${id} not updated for ${this.host}: invalid or missing API value.`);
			}
		}

		this.adapter.log.debug(`PID parameters response processed for ${this.host}.`);
	}

	/**
	 * Reads the predictive heating type from the Mill API.
	 *
	 * @param skipIfBusy - Skip the request if another API request is running.
	 */
	private async getPredictiveHeatingType(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getPredictiveHeatingType started for ${this.host}.`);
		const data = await this.callApi("/predictive-heating-type", skipIfBusy);
		if (!data) {
			return;
		}

		if (typeof data.predictive_heating_type === "string") {
			this.setStateChanged("settings.predictive_heating_type", data.predictive_heating_type);
		} else {
			this.adapter.log.debug(
				`Predictive heating type not updated for ${this.host}: invalid or missing API value.`,
			);
		}
	}

	private async getTemperatureCalibrationOffset(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getTemperatureCalibrationOffset started for ${this.host}.`);
		const data = await this.callApi("/temperature-calibration-offset", skipIfBusy);
		if (!data) {
			return;
		}
		if (isValidNumber(data.value)) {
			this.setStateChanged("settings.temperature_calibration_offset", data.value);
		} else {
			this.adapter.log.debug(
				`Temperature calibration offset not updated for ${this.host}: invalid or missing API value.`,
			);
		}
	}

	/**
	 * Reads all temperature presets from the Mill API.
	 *
	 * @param skipIfBusy - Whether the requests should be skipped if another API request is running.
	 */
	private async getTemperaturePresets(skipIfBusy = false): Promise<void> {
		for (const key of Object.keys(TEMPERATURE_PRESET_TYPES) as TemperaturePresetKey[]) {
			await this.getTemperaturePreset(key, skipIfBusy);
		}
	}

	/**
	 * Reads one temperature preset from the Mill API and updates its state.
	 *
	 * @param key - Temperature preset to read.
	 * @param skipIfBusy - Whether the request should be skipped if another API request is running.
	 */
	private async getTemperaturePreset(key: TemperaturePresetKey, skipIfBusy = false): Promise<void> {
		const type = TEMPERATURE_PRESET_TYPES[key];
		this.adapter.log.debug(`getTemperaturePreset started for ${type} on ${this.host}.`);

		const data = await this.callApi("/set-temperature", skipIfBusy, "GET", { type });
		if (!data) {
			return;
		}

		if (isValidNumber(data.value)) {
			this.setStateChanged(`settings.temperature.${key}`, data.value);
		} else {
			this.adapter.log.debug(`${type} temperature not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	/**
	 * Reads the time-zone offset. The endpoint is optional: it is missing on some devices (HTTP 4xx) and
	 * broken from firmware 0x260422 on (HTTP 503, "Failed to create response body"; source: openHAB
	 * Mill LAN binding, issue #1 and CHANGELOG 1.0.2). In both cases it is no longer polled until the
	 * firmware version changes, and the device is never marked offline because of it.
	 *
	 * @param skipIfBusy - Skip the request if another API request is currently running.
	 */
	private async getTimezoneOffset(skipIfBusy = false): Promise<void> {
		if (
			this.timezoneOffsetSupport === TimezoneOffsetSupport.Missing ||
			this.timezoneOffsetSupport === TimezoneOffsetSupport.Broken
		) {
			return;
		}
		this.adapter.log.debug(`getTimezoneOffset started for ${this.host}.`);
		const failure: ApiFailure = {};
		const data = await this.callApi("/timezone-offset", skipIfBusy, "GET", undefined, false, failure);
		const support = classifyTimezoneOffset(data, failure);

		if (support === TimezoneOffsetSupport.Missing || support === TimezoneOffsetSupport.Broken) {
			this.timezoneOffsetSupport = support;
			const answer = [
				failure.httpStatus !== undefined ? `HTTP ${failure.httpStatus}` : undefined,
				failure.apiStatus !== undefined ? `status=${sanitizeLogMessage(failure.apiStatus)}` : undefined,
			]
				.filter(Boolean)
				.join(", ");
			this.adapter.log.info(
				`Time-zone offset of ${this.userDefinedName} is ${support === TimezoneOffsetSupport.Missing ? "not supported" : "not readable"} with firmware ${sanitizeLogMessage(this.firmwareVersion ?? "unknown")} (${answer}); it is no longer polled until the firmware changes.`,
			);
			return;
		}
		if (support === TimezoneOffsetSupport.Unknown) {
			if (data) {
				this.adapter.log.debug(`Timezone offset not updated for ${this.host}: invalid or missing API value.`);
			}
			return;
		}

		this.timezoneOffsetSupport = TimezoneOffsetSupport.Supported;
		if (isValidTimezoneOffset(data?.timezone_offset)) {
			this.setStateChanged("system.timezone_offset", data.timezone_offset);
		} else {
			this.adapter.log.debug(`Timezone offset of ${this.host} has not been set on the device yet.`);
		}
	}

	/**
	 * Reads the vacation period from the Mill API and updates the corresponding state.
	 *
	 * @param skipIfBusy - Skip the request if another API request is currently running.
	 */
	private async getVacationMode(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getVacationMode started for ${this.host}.`);
		const data = await this.callApi("/vacation-mode", skipIfBusy);
		if (!data) {
			return;
		}

		const startTimestamp = data.start_timestamp;
		const endTimestamp = data.end_timestamp;

		// Both timestamps must be non-negative integers.
		const isValidTimestamp = (value: unknown): value is number =>
			typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

		if (!isValidTimestamp(startTimestamp) || !isValidTimestamp(endTimestamp)) {
			this.adapter.log.debug(`Vacation mode not updated for ${this.host}: invalid or missing API values.`);
			return;
		}

		// Convert API timestamps (minutes since Unix epoch) into local date/time strings.
		// A timestamp of zero indicates that the corresponding date is not set.
		const start = startTimestamp === 0 ? null : formatTimestamp(startTimestamp, "minutes");
		const end = endTimestamp === 0 ? null : formatTimestamp(endTimestamp, "minutes");

		if (start === undefined || end === undefined) {
			this.adapter.log.debug(`Vacation mode not updated for ${this.host}: timestamp conversion failed.`);
			return;
		}

		this.setStateChanged("settings.vacation_mode.period", JSON.stringify({ start, end }, null, 2));
	}

	/**
	 * Reads the weekly program and updates its active flag and JSON switching points.
	 *
	 * Mill reports switching points as minutes since Monday 00:00. They are
	 * converted to the day/time/type representation used by mill-local.
	 *
	 * @param skipIfBusy Skip the request when another API request is running.
	 */
	private async getWeeklyProgram(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getWeeklyProgram started for ${this.host}.`);
		const data = await this.callApi("/weekly-program", skipIfBusy);
		if (!data) {
			return;
		}

		if (typeof data.active === "boolean") {
			this.setStateChanged("settings.weekly_program.active", data.active);
		} else {
			this.adapter.log.debug(
				`Weekly program active flag not updated for ${this.host}: invalid or missing API value.`,
			);
		}

		const timers = this.formatWeeklyProgramTimers(data.timers);
		if (timers !== undefined) {
			this.setStateChanged("settings.weekly_program.timers", timers);
		}
	}

	/**
	 * Validates and converts Mill weekly-program switching points to mill-local JSON.
	 *
	 * @param value Raw timers field from the Mill API response.
	 * @returns JSON string, or undefined when the response is invalid.
	 */
	private formatWeeklyProgramTimers(value: unknown): string | undefined {
		if (!Array.isArray(value)) {
			this.adapter.log.debug(`Weekly program timers not updated for ${this.host}: invalid or missing API value.`);
			return undefined;
		}

		const formattedTimers: Array<{ day: string; time: string; type: string }> = [];

		for (const entry of value) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				this.adapter.log.debug(`Weekly program timers not updated for ${this.host}: invalid timer entry.`);
				return undefined;
			}

			const timer = entry as Record<string, unknown>;
			const name = timer.name;
			const timestamp = timer.timestamp;

			if (
				typeof name !== "string" ||
				!WEEKLY_PROGRAM_TEMPERATURE_TYPES.has(name) ||
				!isValidNumber(timestamp, { integer: true, min: 0, max: 7 * 24 * 60 - 1 })
			) {
				this.adapter.log.debug(`Weekly program timers not updated for ${this.host}: invalid timer values.`);
				return undefined;
			}

			const day = WEEKLY_PROGRAM_DAYS[Math.floor(timestamp / (24 * 60))];

			const minutesOfDay = timestamp % (24 * 60);
			const hours = Math.floor(minutesOfDay / 60);
			const minutes = minutesOfDay % 60;

			formattedTimers.push({
				day,
				time: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`,
				type: name,
			});
		}

		return JSON.stringify(formattedTimers);
	}

	private async getHeatingLevelPercentage(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getHeatingLevelPercentage started for ${this.host}.`);
		const data = await this.callApi("/oil-heater-power", skipIfBusy);
		if (!data) {
			return;
		}
		const level = readHeatingLevelPercentage(data);
		if (level !== undefined) {
			this.setStateChanged("settings.heating_level_percentage", level);
		} else {
			this.adapter.log.debug(`Oil heater power not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	private async getLimitedHeatingPower(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getLimitedHeatingPower started for ${this.host}.`);
		const data = await this.callApi("/limited-heating-power", skipIfBusy);
		if (!data) {
			return;
		}
		if (isValidNumber(data.limited_heating_power)) {
			this.setStateChanged("settings.limited_heating_power", data.limited_heating_power);
		} else {
			this.adapter.log.debug(`Limited heating power not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	private async getAdditionalMode(skipIfBusy = false): Promise<void> {
		this.adapter.log.debug(`getAdditionalMode started for ${this.host}.`);
		const data = await this.callApi("/additional-socket-mode", skipIfBusy);
		if (!data) {
			return;
		}
		const additionalMode = isValidNumber(data.additional_mode, { integer: true, min: 0, max: 4 })
			? data.additional_mode
			: undefined;
		if (additionalMode !== undefined) {
			this.setStateChanged("settings.additional_mode", additionalMode);
		} else {
			this.adapter.log.debug(`Additional mode not updated for ${this.host}: invalid or missing API value.`);
		}
	}

	private async setChildLock(value: boolean): Promise<void> {
		const data = await this.callApi("/child-lock", false, "POST", { value });

		if (!data) {
			this.adapter.log.error(`Failed to set child lock for ${this.userDefinedName} to ${value}.`);
			await this.getChildLock();
			return;
		}

		this.setStateChanged("settings.child_lock", value);
		await this.getChildLock();
	}

	/**
	 * Sets whether the heater is allowed to communicate with the cloud.
	 *
	 * A device reboot is required for the change to take effect.
	 *
	 * @param value - Whether cloud communication should be allowed.
	 */
	private async setCloudCommunication(value: boolean): Promise<void> {
		const data = await this.callApi("/cloud-communication", false, "POST", { value });

		if (!data) {
			this.adapter.log.error(`Failed to set cloud communication for ${this.userDefinedName} to ${value}.`);
			await this.getCloudCommunication();
			return;
		}

		this.setStateChanged("system.cloud_communication", value);
		this.adapter.log.info(
			`Cloud communication setting updated for ${this.userDefinedName}. A device reboot is required to apply the change.`,
		);
	}

	private async setCommercialLock(value: boolean): Promise<void> {
		const data = await this.callApi("/commercial-lock", false, "POST", { value });

		if (!data) {
			this.adapter.log.error(`Failed to set commercial lock for ${this.userDefinedName} to ${value}.`);
			await this.getCommercialLock();
			return;
		}

		this.setStateChanged("settings.commercial_lock", value);
		await this.getCommercialLock();
	}

	/**
	 * Sets the regulator controller type through the Mill API.
	 *
	 * @param value - Controller type to set.
	 */
	private async setControllerType(value: string): Promise<void> {
		const validTypes = ["pid", "hysteresis_or_slow_pid"];
		if (!validTypes.includes(value)) {
			this.adapter.log.warn(
				`Invalid controller type for ${this.userDefinedName}: "${sanitizeLogMessage(value)}".`,
			);
			await this.restoreRejectedWrite("settings.controller_type");
			return;
		}

		const data = await this.callApi("/controller-type", false, "POST", {
			regulator_type: value,
		});

		if (!data) {
			this.adapter.log.error(`Failed to set controller type for ${this.userDefinedName} to "${value}".`);
			await this.getControllerType();
			return;
		}

		this.setStateChanged("settings.controller_type", value);

		// Read back the controller type after a successful write.
		await this.getControllerType();
	}

	private async setCustomName(value: string): Promise<void> {
		if (typeof value !== "string" || !value.trim() || value.trim().length > 32) {
			this.adapter.log.warn(`Invalid custom name for ${this.userDefinedName}: "${sanitizeLogMessage(value)}".`);
			await this.restoreRejectedWrite("status.custom_name");
			return;
		}
		const data = await this.callApi("/set-custom-name", false, "POST", { device_name: value.trim() });
		if (!data) {
			this.adapter.log.error(
				`Failed to set custom name for ${this.userDefinedName} to "${sanitizeLogMessage(value)}".`,
			);
			const status = await this.getStatus();
			if (status) {
				this.writeStatus(status);
			}
			return;
		}
		this.setStateChanged("status.custom_name", value.trim());
		await this.updateSlowData();
	}

	private async setOpenWindowSetting(key: OpenWindowSettingKey, value: boolean | number): Promise<void> {
		const stateId = this.getStateId(`settings.open_window.${key}`);
		const isIntegerSetting = key === "drop_time_range" || key === "increase_temperature_threshold";

		// Validate the requested value.
		if (key === "enabled") {
			if (typeof value !== "boolean") {
				this.adapter.log.warn(`Invalid value for ${stateId}: expected a boolean.`);
				await this.restoreRejectedWrite(`settings.open_window.${key}`);
				return;
			}
		} else {
			if (!isValidNumber(value, { integer: isIntegerSetting })) {
				this.adapter.log.warn(
					`Invalid value for ${stateId}: expected a ${isIntegerSetting ? "finite integer" : "finite number"}.`,
				);
				await this.restoreRejectedWrite(`settings.open_window.${key}`);
				return;
			}
		}

		if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
			return;
		}

		try {
			// Load the current configuration if it has not been read yet.
			if (!this.openWindowSettings) {
				await this.getOpenWindow();
			}

			if (!this.openWindowSettings) {
				this.adapter.log.error(
					`Cannot set open window setting for ${this.userDefinedName}: current configuration is unavailable.`,
				);
				return;
			}

			// Serialize configuration changes to prevent concurrent writes from overwriting each other.
			let writeFailed = false;
			const updated = await this.apiMutex.runExclusive(async (): Promise<boolean> => {
				if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
					return false;
				}

				const currentSettings = this.openWindowSettings;
				if (!currentSettings) {
					return false;
				}

				const nextSettings: OpenWindowSettings = {
					...currentSettings,
					[key]: value,
				};

				const data = await this.performApiRequest("/open-window", "POST", nextSettings);

				if (!data) {
					this.adapter.log.error(`Failed to set open window setting ${key} for ${this.userDefinedName}.`);
					writeFailed = true;
					return false;
				}

				this.openWindowSettings = nextSettings;
				this.setStateChanged(`settings.open_window.${key}`, value);
				return true;
			});

			// Read back the complete configuration after a successful write.
			/* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition */
			if (updated || writeFailed) {
				await this.getOpenWindow();
			}
		} catch (error) {
			if (error === E_CANCELED) {
				this.adapter.log.debug(`Open window write canceled for ${this.userDefinedName} during shutdown.`);
				return;
			}

			this.adapter.log.error(
				`Error setting open window configuration for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Sets the predictive heating type through the Mill API.
	 *
	 * @param value - Predictive heating type to set.
	 */
	private async setPredictiveHeatingType(value: string): Promise<void> {
		const validTypes = ["Off", "Simple", "Advanced"];
		if (!validTypes.includes(value)) {
			this.adapter.log.warn(
				`Invalid predictive heating type for ${this.userDefinedName}: "${sanitizeLogMessage(value)}".`,
			);
			await this.restoreRejectedWrite("settings.predictive_heating_type");
			return;
		}

		const data = await this.callApi("/predictive-heating-type", false, "POST", {
			predictive_heating_type: value,
		});

		if (!data) {
			this.adapter.log.error(
				`Failed to set predictive heating type for ${this.userDefinedName} to "${sanitizeLogMessage(value)}".`,
			);
			await this.getPredictiveHeatingType();
			return;
		}

		this.setStateChanged("settings.predictive_heating_type", value);

		// Read back the predictive heating type after a successful write.
		await this.getPredictiveHeatingType();
	}

	/**
	 * Updates a PID parameter and sends the complete parameter set to the Mill API.
	 *
	 * @param key - PID parameter to update.
	 * @param value - New parameter value.
	 */
	private async setPidParameter(key: PidParameterKey, value: number): Promise<void> {
		if (detectDeviceType(this.modelName) !== MillDeviceType.Panel) {
			this.adapter.log.warn(`PID parameter can only be set for panel heaters (${this.userDefinedName}).`);
			return;
		}
		const stateId = this.getStateId(`settings.pid_parameters.${key}`);

		// Validate the requested value.
		if (!isValidNumber(value, { min: 0 })) {
			this.adapter.log.warn(`Invalid value for ${stateId}: expected a finite non-negative number.`);
			await this.restoreRejectedWrite(`settings.pid_parameters.${key}`);
			return;
		}

		if (key === "windup_limit_percentage" && value > 100) {
			this.adapter.log.warn(`Invalid value for ${stateId}: expected a value between 0 and 100.`);
			await this.restoreRejectedWrite(`settings.pid_parameters.${key}`);
			return;
		}

		if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
			return;
		}

		try {
			// Load the current configuration if it has not been read yet.
			if (!this.pidParameters) {
				await this.getPidParameters();
			}

			if (!this.pidParameters) {
				this.adapter.log.error(
					`Cannot set PID parameter for ${this.userDefinedName}: current configuration is unavailable.`,
				);
				return;
			}

			// Serialize configuration changes to prevent concurrent writes from overwriting each other.
			let writeFailed = false;
			const updated = await this.apiMutex.runExclusive(async (): Promise<boolean> => {
				if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
					return false;
				}

				const currentParameters = this.pidParameters;
				if (!currentParameters) {
					return false;
				}

				const nextParameters: PidParameters = {
					...currentParameters,
					[key]: value,
				};

				const data = await this.performApiRequest("/pid-parameters", "POST", nextParameters);

				if (!data) {
					this.adapter.log.error(`Failed to set PID parameter ${key} for ${this.userDefinedName}.`);
					writeFailed = true;
					return false;
				}

				this.pidParameters = nextParameters;
				this.setStateChanged(`settings.pid_parameters.${key}`, value);
				return true;
			});

			// Read back the complete configuration after a successful write.
			/* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition */
			if (updated || writeFailed) {
				await this.getPidParameters();
			}
		} catch (error) {
			if (error === E_CANCELED) {
				this.adapter.log.debug(`PID parameter write canceled for ${this.userDefinedName} during shutdown.`);
				return;
			}

			this.adapter.log.error(
				`Error setting PID parameter for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/**
	 * Reboots the heater control MCU.
	 * The API sends its response after the reboot has been performed.
	 */
	private async setReboot(): Promise<void> {
		this.adapter.log.info(`Rebooting heater controller for ${this.userDefinedName}.`);

		const data = await this.callApi("/reboot", false, "POST", undefined, true);

		if (!data) {
			this.adapter.log.error(`Failed to reboot heater controller for ${this.userDefinedName}.`);
			return;
		}

		this.adapter.log.info(`Heater controller reboot completed for ${this.userDefinedName}.`);
	}

	/**
	 * Sets the non-repeatable timers on the Mill device.
	 *
	 * Accepts a JSON array containing local date/time strings and timer types.
	 * Converts local date/time values to Mill API timestamps in minutes.
	 *
	 * @param value - Non-repeatable timers as a JSON string.
	 */
	private async setNonRepeatableTimers(value: string): Promise<void> {
		// Restore the current device timers whenever the input is invalid.
		const rejectValue = async (reason: string): Promise<void> => {
			this.adapter.log.warn(`Invalid non-repeatable timers for ${this.userDefinedName}: ${reason}.`);
			await this.getNonRepeatableTimers();
		};

		let parsed: unknown;

		try {
			parsed = JSON.parse(value);
		} catch {
			await rejectValue("invalid JSON");
			return;
		}

		if (!Array.isArray(parsed)) {
			await rejectValue("expected a JSON array");
			return;
		}

		if (parsed.length > 84) {
			await rejectValue("maximum of 84 timers allowed");
			return;
		}

		const timers: Array<{ value_type: string; time: number }> = [];
		const usedTimestamps = new Set<number>();

		for (const entry of parsed) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				await rejectValue("each timer must be an object");
				return;
			}

			const timer = entry as Record<string, unknown>;

			if (Object.keys(timer).length !== 2 || !("time" in timer) || !("type" in timer)) {
				await rejectValue("each timer must contain exactly time and type");
				return;
			}

			const { time, type } = timer;

			if (typeof time !== "string") {
				await rejectValue("timer time must be a date/time string");
				return;
			}

			if (typeof type !== "string" || !NON_REPEATABLE_TIMER_TYPES.has(type)) {
				await rejectValue(`invalid timer type "${sanitizeLogMessage(String(type))}"`);
				return;
			}

			// Convert local date/time into Unix timestamp minutes using the host timezone.
			const timestamp = parseLocalDateTime(time, "minutes");

			if (timestamp === undefined || timestamp < 0) {
				await rejectValue(`invalid timer date/time "${sanitizeLogMessage(time)}"`);
				return;
			}

			if (usedTimestamps.has(timestamp)) {
				await rejectValue(`duplicate timer time "${sanitizeLogMessage(time)}"`);
				return;
			}

			usedTimestamps.add(timestamp);

			timers.push({
				value_type: type,
				time: timestamp,
			});
		}

		// Send switching points in chronological order.
		timers.sort((a, b) => a.time - b.time);

		const data = await this.callApi("/non-repeatable-timers", false, "POST", {
			non_repeatable_timers: timers,
		});

		if (!data) {
			this.adapter.log.error(`Failed to set non-repeatable timers for ${this.userDefinedName}.`);
			await this.getNonRepeatableTimers();
			return;
		}

		// Read back the complete timer list after a successful write.
		await this.getNonRepeatableTimers();
	}

	private async setOperationMode(value: string): Promise<void> {
		if (value !== MODE_OFF && !isThermostatMode(value)) {
			this.adapter.log.warn(
				`Invalid operation mode for ${this.userDefinedName}: "${sanitizeLogMessage(value)}".`,
			);
			await this.restoreRejectedWrite("control-status.operation_mode");
			return;
		}
		const data = await this.callApi("/operation-mode", false, "POST", { mode: value });
		if (!data) {
			this.adapter.log.error(
				`Failed to set operation mode for ${this.userDefinedName} to "${sanitizeLogMessage(value)}".`,
			);
			await this.getControlStatus();
			return;
		}
		this.setStateChanged("control-status.operation_mode", value);
		this.rememberThermostatMode(value);
		await this.updateFastData();
	}

	/**
	 * Remembers the last thermostat mode, so switching on from "Off" can restore it.
	 *
	 * @param mode - Operation mode reported by or written to the device.
	 */
	private rememberThermostatMode(mode: string): void {
		if (!isThermostatMode(mode)) {
			return;
		}
		this.lastThermostatModeValue = mode;

		// Write only on a change to keep the object database load low.
		if (mode === this.storedThermostatMode || !this.deviceId || this.isUnloading) {
			return;
		}
		const deviceId = this.deviceId;
		this.storedThermostatMode = mode;
		this.adapter.extendObject(deviceId, { native: { lastThermostatMode: mode } }).catch((error: unknown) => {
			// Retry with the next status update.
			if (this.deviceId === deviceId && this.storedThermostatMode === mode) {
				this.storedThermostatMode = undefined;
			}
			this.adapter.log.warn(
				`Failed to store the thermostat mode for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	}

	/** Reads the last thermostat mode stored in the device object, before the first status update needs it. */
	private async loadThermostatMode(): Promise<void> {
		if (!this.deviceId) {
			return;
		}
		let stored: unknown;
		try {
			const object = await this.adapter.getObjectAsync(this.deviceId);
			stored = (object?.native as Record<string, unknown> | undefined)?.lastThermostatMode;
		} catch (error) {
			this.adapter.log.debug(
				`Stored thermostat mode not readable for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// A changed MAC address starts from the value of its own device tree.
		this.storedThermostatMode = isThermostatMode(stored) ? stored : undefined;
		this.lastThermostatModeValue = this.storedThermostatMode;
	}

	private async setTemperature(value: number): Promise<void> {
		if (!isValidNumber(value, { min: 5, max: 35 })) {
			this.adapter.log.warn(`Invalid temperature for ${this.userDefinedName}: ${value} °C (allowed: 5-35 °C).`);
			await this.restoreRejectedWrite("control-status.set_temperature");
			return;
		}
		const data = await this.callApi("/set-temperature", false, "POST", { type: "Normal", value });
		if (!data) {
			this.adapter.log.error(`Failed to set temperature for ${this.userDefinedName} to ${value} °C.`);
			await this.getControlStatus();
			return;
		}
		this.setStateChanged("control-status.set_temperature", value);
		await this.updateFastData();
	}

	/**
	 * Sets one temperature preset through the Mill API.
	 *
	 * @param key - Temperature preset to update.
	 * @param value - New temperature in degrees Celsius.
	 */
	private async setTemperaturePreset(key: TemperaturePresetKey, value: number): Promise<void> {
		if (!isValidNumber(value, { min: 5, max: 35 })) {
			this.adapter.log.warn(`Invalid temperature for ${this.userDefinedName}: ${value} °C (allowed: 5-35 °C).`);
			await this.restoreRejectedWrite(`settings.temperature.${key}`);
			return;
		}
		const type = TEMPERATURE_PRESET_TYPES[key];

		const data = await this.callApi("/set-temperature", false, "POST", {
			type,
			value,
		});

		if (!data) {
			this.adapter.log.error(`Failed to set ${type} temperature for ${this.userDefinedName} to ${value} °C.`);
			await this.getTemperaturePreset(key);
			return;
		}

		this.setStateChanged(`settings.temperature.${key}`, value);

		// Read back the temperature after a successful write.
		await this.getTemperaturePreset(key);
	}

	private async setTimezoneOffset(value: number): Promise<void> {
		if (!isValidNumber(value, { integer: true, min: -840, max: 720 })) {
			this.adapter.log.warn(
				`Invalid timezone offset for ${this.userDefinedName}: ${value} minutes (allowed: -840 to +720).`,
			);
			await this.restoreRejectedWrite("system.timezone_offset");
			return;
		}

		// Write only to a device that returned a valid answer before (offset or "not set").
		if (this.timezoneOffsetSupport === TimezoneOffsetSupport.Unknown) {
			await this.getTimezoneOffset();
		}
		if (this.timezoneOffsetSupport !== TimezoneOffsetSupport.Supported) {
			this.adapter.log.warn(
				`Timezone offset of ${this.userDefinedName} not set: the device returns no valid time-zone offset (firmware ${sanitizeLogMessage(this.firmwareVersion ?? "unknown")}).`,
			);
			return;
		}

		const data = await this.callApi("/timezone-offset", false, "POST", { timezone_offset: value });
		if (!data) {
			this.adapter.log.error(`Failed to set timezone offset for ${this.userDefinedName} to ${value} minutes.`);
			await this.getTimezoneOffset();
			return;
		}

		this.setStateChanged("system.timezone_offset", value);
		await this.getTimezoneOffset();
	}

	/**
	 * Sets the vacation period on the Mill device.
	 *
	 * Accepts a JSON object containing start and end date/time strings.
	 * The special value "reset" clears both timestamps.
	 *
	 * @param value - Vacation period as JSON or the special value "reset".
	 */
	private async setVacationMode(value: string): Promise<void> {
		// Restore the current device values whenever the input is invalid.
		const rejectValue = async (reason: string): Promise<void> => {
			this.adapter.log.warn(`Invalid vacation mode for ${this.userDefinedName}: ${reason}.`);
			await this.getVacationMode();
		};

		let period: { start: string | null; end: string | null };

		if (value === "reset") {
			period = { start: null, end: null };
		} else {
			let parsed: unknown;

			try {
				parsed = JSON.parse(value);
			} catch {
				await rejectValue("invalid JSON.");
				return;
			}

			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				await rejectValue("expected a JSON object.");
				return;
			}

			const data = parsed as Record<string, unknown>;

			if (Object.keys(data).length !== 2 || !("start" in data) || !("end" in data)) {
				await rejectValue("expected exactly start and end.");
				return;
			}

			const start = data.start;
			const end = data.end;

			if ((start !== null && typeof start !== "string") || (end !== null && typeof end !== "string")) {
				await rejectValue("start and end must be date/time strings or null.");
				return;
			}

			period = { start, end };
		}

		// Convert local date/time strings into Mill API timestamps (minutes).
		// A value of null means that the corresponding timestamp is disabled.
		const startTimestamp = period.start === null ? 0 : parseLocalDateTime(period.start, "minutes");
		const endTimestamp = period.end === null ? 0 : parseLocalDateTime(period.end, "minutes");

		if (
			startTimestamp === undefined ||
			endTimestamp === undefined ||
			(startTimestamp > 0 && endTimestamp > 0 && endTimestamp <= startTimestamp)
		) {
			await rejectValue("invalid date format or start/end order.");
			return;
		}

		const data = await this.callApi("/vacation-mode", false, "POST", {
			start_timestamp: startTimestamp,
			end_timestamp: endTimestamp,
		});

		if (!data) {
			this.adapter.log.error(`Failed to set vacation mode for ${this.userDefinedName}.`);
			await this.getVacationMode();
			return;
		}

		this.setStateChanged("settings.vacation_mode.period", JSON.stringify(period, null, 2));
	}

	/**
	 * Sets the weekly program on the Mill device.
	 *
	 * Accepts a JSON array with day, time and temperature type entries.
	 * Converts the entries to the Mill API format (minutes since Monday 00:00).
	 *
	 * @param value - Weekly program as a JSON string.
	 */
	private async setWeeklyProgram(value: string): Promise<void> {
		// Restore the current device program whenever the input is invalid.
		const rejectValue = async (reason: string): Promise<void> => {
			this.adapter.log.warn(`Invalid weekly program for ${this.userDefinedName}: ${reason}.`);
			await this.getWeeklyProgram();
		};

		let parsed: unknown;

		try {
			parsed = JSON.parse(value);
		} catch {
			await rejectValue("invalid JSON");
			return;
		}

		if (!Array.isArray(parsed)) {
			await rejectValue("expected a JSON array");
			return;
		}

		// The adapter allows up to 84 switching points in total. This is equivalent to an illustrative average of
		// 12 points per day over seven days; there is no separate per-day limit.
		if (parsed.length > 84) {
			await rejectValue("maximum of 84 switching points allowed");
			return;
		}

		const timers: Array<{ name: string; timestamp: number }> = [];
		const usedTimestamps = new Set<number>();

		for (const entry of parsed) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
				await rejectValue("each entry must be an object");
				return;
			}

			const timer = entry as Record<string, unknown>;
			const { day, time, type } = timer;

			const dayIndex =
				typeof day === "string" ? WEEKLY_PROGRAM_DAYS.indexOf(day as (typeof WEEKLY_PROGRAM_DAYS)[number]) : -1;
			if (dayIndex < 0) {
				await rejectValue(`invalid day "${sanitizeLogMessage(String(day))}"`);
				return;
			}

			if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
				await rejectValue(`invalid time "${sanitizeLogMessage(String(time))}"`);
				return;
			}

			if (typeof type !== "string" || !WEEKLY_PROGRAM_TEMPERATURE_TYPES.has(type)) {
				await rejectValue(`invalid temperature type "${sanitizeLogMessage(String(type))}"`);
				return;
			}

			const [hours, minutes] = time.split(":").map(Number);
			const timestamp = dayIndex * 1440 + hours * 60 + minutes;

			if (usedTimestamps.has(timestamp)) {
				await rejectValue(`duplicate switching time ${String(day)} ${time}`);
				return;
			}

			usedTimestamps.add(timestamp);
			timers.push({ name: type, timestamp });
		}

		// The API expects switching points in chronological order.
		timers.sort((a, b) => a.timestamp - b.timestamp);

		const data = await this.callApi("/weekly-program", false, "POST", { timers });

		if (!data) {
			this.adapter.log.error(`Failed to set weekly program for ${this.userDefinedName}.`);
			await this.getWeeklyProgram();
			return;
		}

		// Read back the complete program after a successful write.
		await this.getWeeklyProgram();
	}

	private async setHeatingLevelPercentage(value: number): Promise<void> {
		if (detectDeviceType(this.modelName) !== MillDeviceType.Oil) {
			this.adapter.log.warn(
				`Heating level percentage can only be set for oil heaters (${this.userDefinedName}).`,
			);
			return;
		}
		if (value !== 40 && value !== 60 && value !== 100) {
			this.adapter.log.warn(
				`Invalid heating level percentage for ${this.userDefinedName}: ${value}. Allowed values are 40, 60 or 100.`,
			);
			await this.restoreRejectedWrite("settings.heating_level_percentage");
			return;
		}
		const data = await this.callApi("/oil-heater-power", false, "POST", { heating_level_percentage: value });
		if (!data) {
			this.adapter.log.error(`Failed to set heating level percentage for ${this.userDefinedName} to ${value}%.`);
			await this.getHeatingLevelPercentage();
			return;
		}
		this.setStateChanged("settings.heating_level_percentage", value);
		await this.updateFastData();
	}

	private async setLimitedHeatingPower(value: number): Promise<void> {
		if (detectDeviceType(this.modelName) !== MillDeviceType.Panel) {
			this.adapter.log.warn(`Limited heating power can only be set for panel heaters (${this.userDefinedName}).`);
			return;
		}
		if (!isValidNumber(value, { integer: true, min: 10, max: 100 })) {
			this.adapter.log.warn(
				`Invalid limited heating power for ${this.userDefinedName}: ${value}. Allowed values are 10 to 100.`,
			);
			await this.restoreRejectedWrite("settings.limited_heating_power");
			return;
		}
		const data = await this.callApi("/limited-heating-power", false, "POST", { limited_heating_power: value });
		if (!data) {
			this.adapter.log.error(`Failed to set limited heating power for ${this.userDefinedName} to ${value}%.`);
			await this.getLimitedHeatingPower();
			return;
		}
		this.setStateChanged("settings.limited_heating_power", value);
		await this.updateFastData();
	}

	private async setAdditionalMode(value: number): Promise<void> {
		if (detectDeviceType(this.modelName) !== MillDeviceType.WiFiSocket) {
			this.adapter.log.warn(`Additional mode can only be set for socket heaters (${this.userDefinedName}).`);
			return;
		}
		if (!isValidNumber(value, { integer: true, min: 0, max: 4 })) {
			this.adapter.log.warn(
				`Invalid additional mode for ${this.userDefinedName}: ${value}. Allowed values are 0 to 4.`,
			);
			await this.restoreRejectedWrite("settings.additional_mode");
			return;
		}
		const data = await this.callApi("/additional-socket-mode", false, "POST", { additional_mode: value });
		if (!data) {
			this.adapter.log.error(`Failed to set additional mode for ${this.userDefinedName} to ${value}.`);
			await this.getAdditionalMode();
			return;
		}
		this.setStateChanged("settings.additional_mode", value);
		await this.updateFastData();
	}

	private async setTemperatureCalibrationOffset(value: number): Promise<void> {
		if (!isValidNumber(value, { min: -30, max: 30 })) {
			this.adapter.log.warn(
				`Invalid temperature calibration offset for ${this.userDefinedName}: ${value} °C (allowed: -30 - +30 °C).`,
			);
			await this.restoreRejectedWrite("settings.temperature_calibration_offset");
			return;
		}
		const data = await this.callApi("/temperature-calibration-offset", false, "POST", { value });
		if (!data) {
			this.adapter.log.error(
				`Failed to set temperature calibration offset for ${this.userDefinedName} to ${value} °C.`,
			);
			await this.getTemperatureCalibrationOffset();
			return;
		}
		this.setStateChanged("settings.temperature_calibration_offset", value);
		await this.updateFastData();
		await this.updateSlowData();
	}
}
