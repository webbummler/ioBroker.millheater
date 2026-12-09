"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var millHeaterDevice_exports = {};
__export(millHeaterDevice_exports, {
  MillDeviceType: () => MillDeviceType,
  MillHeaterDevice: () => MillHeaterDevice,
  TIMEZONE_OFFSET_NOT_SET: () => TIMEZONE_OFFSET_NOT_SET,
  TimezoneOffsetSupport: () => TimezoneOffsetSupport,
  classifyTimezoneOffset: () => classifyTimezoneOffset,
  detectDeviceType: () => detectDeviceType,
  isValidTimezoneOffset: () => isValidTimezoneOffset,
  normalizeMacAddress: () => normalizeMacAddress,
  readHeatingLevelPercentage: () => readHeatingLevelPercentage
});
module.exports = __toCommonJS(millHeaterDevice_exports);
var http = __toESM(require("node:http"));
var import_async_mutex = require("async-mutex");
var import_utils = require("./utils");
var import_deviceManagement = require("./deviceManagement");
const TEMPERATURE_PRESET_TYPES = {
  comfort: "Comfort",
  sleep: "Sleep",
  away: "Away"
};
const WEEKLY_PROGRAM_TEMPERATURE_TYPES = /* @__PURE__ */ new Set(["Comfort", "Sleep", "Away", "Normal", "Off", "AlwaysHeating"]);
const WEEKLY_PROGRAM_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const NON_REPEATABLE_TIMER_TYPES = /* @__PURE__ */ new Set(["Normal", "Off", "AlwaysHeating"]);
function normalizeMacAddress(macAddress) {
  const normalized = macAddress.replace(/[:-]/g, "").trim().toLowerCase();
  return /^[0-9a-f]{12}$/.test(normalized) ? normalized : void 0;
}
var MillDeviceType = /* @__PURE__ */ ((MillDeviceType2) => {
  MillDeviceType2["Convection"] = "Convection";
  MillDeviceType2["Oil"] = "Oil";
  MillDeviceType2["Panel"] = "Panel";
  MillDeviceType2["Storage"] = "Storage";
  MillDeviceType2["WiFiSocket"] = "Wi-Fi Socket";
  MillDeviceType2["Unknown"] = "Unknown";
  return MillDeviceType2;
})(MillDeviceType || {});
function detectDeviceType(modelName) {
  var _a;
  const normalized = (_a = modelName == null ? void 0 : modelName.toLowerCase()) != null ? _a : "";
  if (normalized.includes("convection")) {
    return "Convection" /* Convection */;
  }
  if (normalized.includes("oil")) {
    return "Oil" /* Oil */;
  }
  if (normalized.includes("panel")) {
    return "Panel" /* Panel */;
  }
  if (normalized.includes("socket")) {
    return "Wi-Fi Socket" /* WiFiSocket */;
  }
  if (normalized.includes("storage")) {
    return "Storage" /* Storage */;
  }
  return "Unknown" /* Unknown */;
}
const API_STATUS_RESPONSE_BODY_FAILED = "Failed to create response body";
const TIMEZONE_OFFSET_NOT_SET = 1440;
var TimezoneOffsetSupport = /* @__PURE__ */ ((TimezoneOffsetSupport2) => {
  TimezoneOffsetSupport2["Unknown"] = "unknown";
  TimezoneOffsetSupport2["Supported"] = "supported";
  TimezoneOffsetSupport2["Missing"] = "missing";
  TimezoneOffsetSupport2["Broken"] = "broken";
  return TimezoneOffsetSupport2;
})(TimezoneOffsetSupport || {});
function isValidTimezoneOffset(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= -840 && value <= 720;
}
function classifyTimezoneOffset(data, failure) {
  if (data) {
    return isValidTimezoneOffset(data.timezone_offset) || data.timezone_offset === TIMEZONE_OFFSET_NOT_SET ? "supported" /* Supported */ : "unknown" /* Unknown */;
  }
  if (failure.apiStatus === API_STATUS_RESPONSE_BODY_FAILED || failure.httpStatus !== void 0 && failure.httpStatus >= 500) {
    return "broken" /* Broken */;
  }
  if (failure.httpStatus !== void 0 && failure.httpStatus >= 400) {
    return "missing" /* Missing */;
  }
  return "unknown" /* Unknown */;
}
function readHeatingLevelPercentage(data) {
  for (const value of [data.value, data.heating_level_percentage]) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return void 0;
}
class MillHeaterDevice {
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
  constructor(adapter, config, callbacks, apiTimeout, pollInterval1, pollInterval2) {
    this.adapter = adapter;
    this.callbacks = callbacks;
    var _a;
    this.host = config.host.trim();
    this.userDefinedName = ((_a = config.userDefinedName) == null ? void 0 : _a.trim()) || this.host;
    this.pollWhenOff = config.pollWhenOff !== false;
    this.apiTimeout = apiTimeout;
    this.pollInterval1 = pollInterval1;
    this.pollInterval2 = pollInterval2;
  }
  /** Device types required by model-specific channels; all other channels are shared by every model. */
  static DEVICE_CHANNEL_TYPES = {
    "settings.pid_parameters": "Panel" /* Panel */
  };
  /** Device types required by model-specific states; all other states are shared by every model. */
  static DEVICE_STATE_TYPES = {
    "control-status.humidity": ["Wi-Fi Socket" /* WiFiSocket */],
    "settings.additional_mode": ["Wi-Fi Socket" /* WiFiSocket */],
    "settings.controller_type": ["Panel" /* Panel */, "Storage" /* Storage */],
    "settings.heating_level_percentage": ["Oil" /* Oil */],
    "settings.limited_heating_power": ["Panel" /* Panel */],
    "settings.pid_parameters.kp": ["Panel" /* Panel */],
    "settings.pid_parameters.ki": ["Panel" /* Panel */],
    "settings.pid_parameters.kd": ["Panel" /* Panel */],
    "settings.pid_parameters.kd_filter_N": ["Panel" /* Panel */],
    "settings.pid_parameters.windup_limit_percentage": ["Panel" /* Panel */]
  };
  static MAX_API_RESPONSE_SIZE = 1024 * 1024;
  /**
   * Maximum number of concurrently pending state-change handlers per device.
   * Prevents unbounded API mutex waiters (CWE-770).
   */
  static MAX_PENDING_STATE_CHANGES = 10;
  apiMutex = new import_async_mutex.Mutex();
  apiTimeout;
  host;
  pollInterval1;
  pollInterval2;
  pollWhenOff;
  apiConnected;
  apiRequestsPaused = false;
  deviceId;
  /** Firmware version from /status; a change triggers a new check of optional endpoints. */
  firmwareVersion;
  isUnloading = false;
  isDisabled = false;
  lastThermostatModeValue;
  /** Value of native.lastThermostatMode in the device object, to write it only when it changes. */
  storedThermostatMode;
  isInitialized = false;
  isObjectsCreated = false;
  modelName = "";
  openWindowSettings;
  pendingStateChanges = 0;
  pidParameters;
  pollingSuspended = false;
  timezoneOffsetSupport = "unknown" /* Unknown */;
  writeQueueOverflowLogged = false;
  discoveryRetryTimer;
  updateFastDataTimer;
  updateSlowDataTimer;
  userDefinedName;
  /** MAC-based device ID, once it has been identified. */
  get id() {
    return this.deviceId;
  }
  /** Current API reachability, independent of whether the heater is switched on. */
  get isConnected() {
    return this.apiConnected === true;
  }
  /** Configured host, either an IP address or a hostname. */
  get configuredHost() {
    return this.host;
  }
  /**
   * Last thermostat mode that was reported by or written to the device.
   * Stored in native.lastThermostatMode of the device object, so it survives an adapter restart.
   */
  get lastThermostatMode() {
    return this.lastThermostatModeValue;
  }
  /** User defined display name. */
  get name() {
    return this.userDefinedName;
  }
  /**
   * Checks whether a channel is supported by this device type.
   *
   * @param channelId - Channel ID to check.
   * @returns Whether the channel is supported.
   */
  isChannelSupported(channelId) {
    const requiredType = MillHeaterDevice.DEVICE_CHANNEL_TYPES[channelId];
    return requiredType === void 0 || detectDeviceType(this.modelName) === requiredType;
  }
  /**
   * Checks whether a state is supported by the device model.
   *
   * @param stateId - State ID relative to the device root.
   * @returns Whether the state is supported.
   */
  isStateSupported(stateId) {
    const requiredTypes = MillHeaterDevice.DEVICE_STATE_TYPES[stateId];
    return requiredTypes === void 0 || requiredTypes.includes(detectDeviceType(this.modelName));
  }
  /** Starts the device by reading its status before creating its object tree. */
  async start() {
    await this.tryInitialize();
  }
  /** Stops polling, pending discovery retries, API requests and resets connection status. */
  async unload() {
    this.isUnloading = true;
    this.stopPolling();
    if (this.discoveryRetryTimer !== void 0) {
      this.adapter.clearTimeout(this.discoveryRetryTimer);
      this.discoveryRetryTimer = void 0;
    }
    this.apiMutex.cancel();
    await this.apiMutex.waitForUnlock();
    if (this.deviceId) {
      this.adapter.setStateChanged(`${this.deviceId}.info.connection`, false, true);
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
  async handleStateChange(id, state) {
    if (this.isUnloading || this.isDisabled || state.ack !== false) {
      return;
    }
    if (this.pendingStateChanges >= MillHeaterDevice.MAX_PENDING_STATE_CHANGES) {
      if (!this.writeQueueOverflowLogged) {
        this.writeQueueOverflowLogged = true;
        this.adapter.log.warn(
          `Rejecting write to ${this.getStateId(id)}: too many pending state changes for ${this.userDefinedName}.`
        );
      }
      return;
    }
    this.pendingStateChanges++;
    try {
      if (!this.isStateSupported(id)) {
        this.adapter.log.warn(
          `Ignoring write to ${this.getStateId(id)}: not supported by ${detectDeviceType(this.modelName)} devices.`
        );
        await this.adapter.setState(this.getStateId(id), null, true);
        return;
      }
      switch (id) {
        case "control-status.operation_mode":
          if (typeof state.val === "string") {
            await this.setOperationMode(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
          }
          break;
        case "control-status.set_temperature":
          if (typeof state.val === "number") {
            await this.setTemperature(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.additional_mode":
          if (typeof state.val === "number") {
            await this.setAdditionalMode(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.child_lock":
          if (typeof state.val === "boolean") {
            await this.setChildLock(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
          }
          break;
        case "settings.commercial_lock":
          if (typeof state.val === "boolean") {
            await this.setCommercialLock(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
          }
          break;
        case "settings.controller_type":
          if (typeof state.val === "string") {
            await this.setControllerType(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
          }
          break;
        case "settings.heating_level_percentage":
          if (typeof state.val === "number") {
            await this.setHeatingLevelPercentage(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.limited_heating_power":
          if (typeof state.val === "number") {
            await this.setLimitedHeatingPower(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.non_repeatable_timers.timers":
          if (typeof state.val === "string") {
            await this.setNonRepeatableTimers(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a JSON string.`);
          }
          break;
        case "settings.predictive_heating_type":
          if (typeof state.val === "string") {
            await this.setPredictiveHeatingType(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
          }
          break;
        case "settings.temperature_calibration_offset":
          if (typeof state.val === "number") {
            await this.setTemperatureCalibrationOffset(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.open_window.enabled":
          if (typeof state.val === "boolean") {
            await this.setOpenWindowSetting("enabled", state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
          }
          break;
        case "settings.open_window.drop_temperature_threshold":
        case "settings.open_window.drop_time_range":
        case "settings.open_window.increase_temperature_threshold":
        case "settings.open_window.increase_time_range":
        case "settings.open_window.max_time":
          if (typeof state.val === "number") {
            const settingKey = id.substring("settings.open_window.".length);
            await this.setOpenWindowSetting(settingKey, state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.pid_parameters.kp":
        case "settings.pid_parameters.ki":
        case "settings.pid_parameters.kd":
        case "settings.pid_parameters.kd_filter_N":
        case "settings.pid_parameters.windup_limit_percentage":
          if (typeof state.val === "number") {
            const parameterKey = id.substring("settings.pid_parameters.".length);
            await this.setPidParameter(parameterKey, state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.temperature.comfort":
        case "settings.temperature.sleep":
        case "settings.temperature.away":
          if (typeof state.val === "number") {
            const key = id.slice("settings.temperature.".length);
            await this.setTemperaturePreset(key, state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
          }
          break;
        case "settings.vacation_mode.reset":
          if (state.val === true) {
            try {
              await this.setVacationMode("reset");
            } finally {
              this.setStateChanged("settings.vacation_mode.reset", false);
            }
          }
          break;
        case "settings.vacation_mode.period":
          if (typeof state.val === "string") {
            await this.setVacationMode(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a JSON string.`);
          }
          break;
        case "settings.weekly_program.timers":
          if (typeof state.val === "string") {
            await this.setWeeklyProgram(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a JSON string.`);
          }
          break;
        case "status.custom_name":
          if (typeof state.val === "string") {
            await this.setCustomName(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a string.`);
          }
          break;
        case "system.cloud_communication":
          if (typeof state.val === "boolean") {
            await this.setCloudCommunication(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a boolean.`);
          }
          break;
        case "system.reboot":
          if (state.val === true) {
            try {
              await this.setReboot();
            } finally {
              this.setStateChanged("system.reboot", false);
            }
          }
          break;
        case "system.timezone_offset":
          if (typeof state.val === "number") {
            await this.setTimezoneOffset(state.val);
          } else {
            this.adapter.log.warn(`Invalid value for ${this.getStateId(id)}: expected a number.`);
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
  async pauseApiRequests() {
    this.apiRequestsPaused = true;
    await this.apiMutex.runExclusive(() => void 0);
  }
  /**
   * Resumes API requests after the device identity change is complete.
   */
  resumeApiRequests() {
    this.apiRequestsPaused = false;
  }
  getStateId(id) {
    if (!this.deviceId) {
      throw new Error("Cannot access a device state before the device has been identified.");
    }
    return `${this.deviceId}.${id}`;
  }
  setStateChanged(id, value) {
    if (!this.deviceId || this.isUnloading) {
      return;
    }
    void this.adapter.setStateChanged(`${this.deviceId}.${id}`, value, true);
  }
  async tryInitialize() {
    if (this.isUnloading || this.isDisabled || this.isInitialized) {
      return;
    }
    const status = await this.getStatus();
    if (!status || !await this.processStatus(status)) {
      this.scheduleDiscoveryRetry();
      return;
    }
    await this.updateFastData();
    await this.updateSlowData();
    this.isInitialized = true;
    this.startPolling();
    this.adapter.log.info(`Mill device ${this.userDefinedName} (${this.deviceId} initialized at ${this.host}.`);
  }
  scheduleDiscoveryRetry() {
    if (this.isUnloading || this.isDisabled || this.isInitialized || this.discoveryRetryTimer !== void 0) {
      return;
    }
    this.discoveryRetryTimer = this.adapter.setTimeout(() => {
      this.discoveryRetryTimer = void 0;
      void this.tryInitialize().catch((error) => {
        this.adapter.log.error(
          `Device initialization failed for ${this.host}: ${error instanceof Error ? error.message : String(error)}`
        );
        this.scheduleDiscoveryRetry();
      });
    }, this.pollInterval1 * 1e3);
  }
  async acceptMacAddress(macAddress) {
    const newDeviceId = normalizeMacAddress(macAddress);
    if (!newDeviceId) {
      this.adapter.log.warn(`Invalid MAC address reported by ${this.host}: ${(0, import_utils.sanitizeLogMessage)(macAddress)}`);
      return this.isObjectsCreated && this.deviceId !== void 0;
    }
    if (this.deviceId === newDeviceId && this.isObjectsCreated) {
      return true;
    }
    const previousDeviceId = this.deviceId;
    const accepted = await this.callbacks.onIdentified(this, newDeviceId, previousDeviceId);
    if (!accepted) {
      this.disable(
        `MAC address ${(0, import_utils.sanitizeLogMessage)(macAddress)} is already assigned to another configured device.`
      );
      return false;
    }
    if (previousDeviceId && previousDeviceId !== newDeviceId) {
      this.openWindowSettings = void 0;
      this.pidParameters = void 0;
    }
    this.deviceId = newDeviceId;
    this.isObjectsCreated = false;
    await this.callbacks.createObjects(this);
    this.isObjectsCreated = true;
    await this.loadThermostatMode();
    this.resumeApiRequests();
    this.adapter.log.info(
      previousDeviceId && previousDeviceId !== newDeviceId ? `Mill device at ${this.host} changed MAC address: ${previousDeviceId} -> ${newDeviceId}.` : `Mill device ${this.userDefinedName} identified with MAC address ${(0, import_utils.sanitizeLogMessage)(macAddress)}.`
    );
    return true;
  }
  disable(reason) {
    this.isDisabled = true;
    this.stopPolling();
    if (this.apiConnected !== false) {
      this.updateApiConnectionState(false);
    }
    this.adapter.log.error(`Mill device ${this.userDefinedName} ${this.host}) disabled: ${reason}`);
  }
  updateInfoStates() {
    if (!this.deviceId) {
      return;
    }
    const values = [
      ["info.name", this.userDefinedName],
      ["info.host", this.host],
      ["info.deviceType", this.modelName ? detectDeviceType(this.modelName) : void 0]
    ];
    for (const [id, value] of values) {
      if (value !== void 0) {
        this.setStateChanged(id, value);
      }
    }
  }
  updateApiConnectionState(connected, path, error) {
    if (connected && (this.isDisabled || this.isUnloading)) {
      return;
    }
    const previousState = this.apiConnected;
    this.setStateChanged("info.connection", connected);
    if (previousState === connected) {
      if (!connected && error) {
        this.adapter.log.debug(
          `Mill API request${path ? ` for ${path}` : ""} at ${this.host} failed: ${(0, import_utils.sanitizeLogMessage)(String(error.message))}`
        );
      }
      return;
    }
    this.apiConnected = connected;
    this.callbacks.onConnectionChanged(this);
    if (connected) {
      this.adapter.log.info(
        previousState === false ? `Mill device ${this.userDefinedName} connection restored.` : `HTTP connection established with ${this.userDefinedName}.`
      );
      return;
    }
    const reason = error ? `${path ? `${path}: ` : ""}${error.message}` : "Unknown error";
    this.adapter.log.warn(
      `${previousState === true ? "Mill device connection lost" : "Mill device is not reachable"} (${this.userDefinedName}, ${this.host}): ${(0, import_utils.sanitizeLogMessage)(reason)}`
    );
  }
  /**
   * Reads the "status" field of a response body, if the body is a JSON object.
   *
   * @param body - Raw response body
   * @returns Status text, undefined if there is none
   */
  static readApiStatus(body) {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const status = parsed.status;
        return typeof status === "string" ? status : void 0;
      }
    } catch {
    }
    return void 0;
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
  async callApi(path, skipIfBusy = false, method = "GET", body, allowEmptyResponse = false, failure) {
    if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
      return void 0;
    }
    if (skipIfBusy && method !== "GET") {
      throw new Error("The skip option is only supported for GET requests.");
    }
    try {
      const executeRequest = () => {
        if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
          return Promise.resolve(void 0);
        }
        return this.performApiRequest(path, method, body, allowEmptyResponse, failure);
      };
      const result = skipIfBusy ? await (0, import_async_mutex.tryAcquire)(this.apiMutex).runExclusive(executeRequest) : await this.apiMutex.runExclusive(executeRequest);
      this.adapter.log.debug(
        `API response for ${this.host} "${path}": ${(0, import_utils.sanitizeLogMessage)(String(JSON.stringify(result)))}`
      );
      return result;
    } catch (error) {
      if (error === import_async_mutex.E_ALREADY_LOCKED) {
        this.adapter.log.debug(
          `Skipping API request ${method} ${path} for ${this.host}: another request is running.`
        );
        return void 0;
      }
      if (error === import_async_mutex.E_CANCELED && this.isUnloading) {
        this.adapter.log.debug(`Canceled API request ${method} ${path} for ${this.host} during shutdown.`);
        return void 0;
      }
      this.adapter.log.error(
        `Error executing API request ${method} ${path} for ${this.host}: ${error instanceof Error ? error.message : String(error)}`
      );
      return void 0;
    }
  }
  async performApiRequest(path, method = "GET", body, allowEmptyResponse = false, failure) {
    const logFailure = (message) => {
      if (failure) {
        this.adapter.log.debug(message);
      } else {
        this.adapter.log.error(message);
      }
    };
    const url = `http://${this.host}${path}`;
    const headers = {};
    const jsonBody = body !== void 0 ? JSON.stringify(body) : void 0;
    if (jsonBody !== void 0) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(jsonBody);
    }
    this.adapter.log.debug(
      `Request: ${method} ${url}, Header: ${JSON.stringify(headers)}, Request body: ${jsonBody}`
    );
    return new Promise((resolve) => {
      let settled = false;
      let responseReceived = false;
      const request = http.request(url, { method, headers });
      const totalTimeout = this.adapter.setTimeout(() => {
        request.destroy(new Error(`Total timeout calling ${path}.`));
      }, this.apiTimeout * 1e3);
      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        this.adapter.clearTimeout(totalTimeout);
        resolve(result);
      };
      const handleRequestError = (error) => {
        if (settled) {
          return;
        }
        if (failure) {
          failure.networkError = error.message;
          this.adapter.log.debug(
            `Optional Mill API request ${path} at ${this.host} failed: ${(0, import_utils.sanitizeLogMessage)(error.message)}`
          );
        } else {
          this.updateApiConnectionState(false, path, error);
        }
        finish(void 0);
      };
      request.on("response", (response) => {
        responseReceived = true;
        let data = "";
        let receivedBytes = 0;
        response.on("data", (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MillHeaterDevice.MAX_API_RESPONSE_SIZE) {
            response.destroy(
              new Error(
                `API response from ${path} exceeds the maximum size of ${MillHeaterDevice.MAX_API_RESPONSE_SIZE} bytes.`
              )
            );
            return;
          }
          data += chunk.toString("utf8");
        });
        response.on("error", handleRequestError);
        response.on("close", () => {
          if (!settled && !response.complete) {
            handleRequestError(new Error(`Incomplete HTTP response for ${path}.`));
          }
        });
        response.on("end", () => {
          if (settled) {
            return;
          }
          const statusCode = response.statusCode;
          this.adapter.log.debug(`HTTP status for ${path} at ${this.host}: ${statusCode != null ? statusCode : "undefined"}`);
          if (path !== "/status" && this.deviceId && this.isObjectsCreated) {
            this.updateApiConnectionState(true);
          }
          if (statusCode === void 0 || statusCode < 200 || statusCode >= 300) {
            if (failure) {
              failure.httpStatus = statusCode;
              failure.apiStatus = MillHeaterDevice.readApiStatus(data);
            }
            logFailure(
              `Mill API request failed for ${path} at ${this.host}: HTTP ${statusCode != null ? statusCode : "unknown"}.`
            );
            if (data.trim()) {
              logFailure(`Mill API response from ${this.host}: ${(0, import_utils.sanitizeLogMessage)(data)}`);
            }
            finish(void 0);
            return;
          }
          if (!data.trim()) {
            if (allowEmptyResponse) {
              finish({ status: "ok" });
              return;
            }
            this.adapter.log.error(`Empty response from ${path} at ${this.host}.`);
            finish(void 0);
            return;
          }
          try {
            const parsed = JSON.parse(data);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              this.adapter.log.error(
                `Invalid API response from ${path} at ${this.host}: response is not an object.`
              );
              finish(void 0);
              return;
            }
            const dataRecord = parsed;
            if (dataRecord.status !== "ok") {
              if (failure) {
                failure.apiStatus = String(dataRecord.status);
              }
              logFailure(
                `Mill API rejected request to ${path} at ${this.host}: status=${(0, import_utils.sanitizeLogMessage)(String(dataRecord.status))}.`
              );
              finish(void 0);
              return;
            }
            finish(dataRecord);
          } catch (error) {
            this.adapter.log.error(
              `Invalid JSON response from ${path} at ${this.host}: ${(0, import_utils.sanitizeLogMessage)(error instanceof Error ? error.message : String(error))}`
            );
            finish(void 0);
          }
        });
      });
      request.on("upgrade", (response, socket) => {
        handleRequestError(new Error(`Unexpected HTTP ${response.statusCode} protocol upgrade for ${path}.`));
        socket.destroy();
      });
      request.on("error", handleRequestError);
      request.on("close", () => {
        if (!settled && !responseReceived) {
          handleRequestError(new Error(`Connection closed before response for ${path}.`));
        }
      });
      request.setTimeout(this.apiTimeout * 1e3, () => {
        request.destroy(new Error(`Timeout calling ${path}.`));
      });
      if (jsonBody !== void 0) {
        request.write(jsonBody);
      }
      request.end();
    });
  }
  async getStatus(skipIfBusy = false) {
    this.adapter.log.debug(`getStatus started for ${this.host}.`);
    const data = await this.callApi("/status", skipIfBusy);
    if (!data) {
      return void 0;
    }
    return {
      modelName: typeof data.name === "string" && data.name.trim() ? data.name.trim() : void 0,
      customName: typeof data.custom_name === "string" ? data.custom_name : void 0,
      version: typeof data.version === "string" ? data.version : void 0,
      operationKey: typeof data.operation_key === "string" ? data.operation_key : void 0,
      macAddress: typeof data.mac_address === "string" && data.mac_address.trim() !== "" ? data.mac_address.trim() : void 0
    };
  }
  /**
   * Processes a status response after validating its model name and MAC address.
   * Registers the device and updates its status and information states.
   *
   * @param status - Status response returned by the Mill API.
   * @returns Whether the status response was successfully processed.
   */
  async processStatus(status) {
    if (!status.modelName || !status.macAddress || !normalizeMacAddress(status.macAddress)) {
      this.adapter.log.debug(
        `Mill status response from ${this.host} does not contain a valid model name and MAC address; initialization will be retried.`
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
    this.updateApiConnectionState(true);
    return true;
  }
  /**
   * Remembers the firmware version. After a firmware change, optional endpoints that were switched off
   * for the previous firmware are checked again.
   *
   * @param version - Firmware version from /status
   */
  updateFirmwareVersion(version) {
    if (version === void 0 || version === this.firmwareVersion) {
      return;
    }
    const previousVersion = this.firmwareVersion;
    this.firmwareVersion = version;
    if (previousVersion !== void 0 && this.timezoneOffsetSupport !== "unknown" /* Unknown */) {
      if (this.timezoneOffsetSupport !== "supported" /* Supported */) {
        this.adapter.log.info(
          `Firmware of ${this.userDefinedName} changed from ${(0, import_utils.sanitizeLogMessage)(previousVersion)} to ${(0, import_utils.sanitizeLogMessage)(version)}; checking the time-zone offset again.`
        );
      }
      this.timezoneOffsetSupport = "unknown" /* Unknown */;
    }
  }
  writeStatus(status) {
    const values = [
      ["status.name", status.modelName],
      ["status.custom_name", status.customName],
      ["status.version", status.version],
      ["status.operation_key", status.operationKey],
      ["status.mac_address", status.macAddress]
    ];
    for (const [id, value] of values) {
      if (value !== void 0) {
        this.setStateChanged(id, value);
      }
    }
  }
  async updateFastData(isPolling = false) {
    try {
      if (!this.modelName) {
        const status = await this.getStatus(isPolling);
        if (status) {
          await this.processStatus(status);
        }
      }
      await this.getControlStatus(isPolling);
      if (this.pollingSuspended) {
        return;
      }
      switch (detectDeviceType(this.modelName)) {
        case "Oil" /* Oil */:
          await this.getHeatingLevelPercentage(isPolling);
          break;
        case "Panel" /* Panel */:
          await this.getLimitedHeatingPower(isPolling);
          break;
        case "Wi-Fi Socket" /* WiFiSocket */:
          await this.getAdditionalMode(isPolling);
          break;
        case "Convection" /* Convection */:
        case "Storage" /* Storage */:
        case "Unknown" /* Unknown */:
          break;
      }
    } finally {
      if (isPolling && !this.isUnloading && !this.isDisabled && !this.pollingSuspended) {
        this.scheduleFastPolling();
      }
    }
  }
  async updateSlowData(isPolling = false) {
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
        case "Panel" /* Panel */:
          await this.getPidParameters(isPolling);
          await this.getControllerType(isPolling);
          break;
        case "Storage" /* Storage */:
          await this.getControllerType(isPolling);
          break;
        case "Convection" /* Convection */:
        case "Oil" /* Oil */:
        case "Wi-Fi Socket" /* WiFiSocket */:
        case "Unknown" /* Unknown */:
          break;
      }
    } finally {
      if (isPolling && !this.isUnloading && !this.isDisabled && !this.pollingSuspended) {
        this.scheduleSlowPolling();
      }
    }
  }
  startPolling() {
    if (this.isUnloading || this.isDisabled || this.pollingSuspended || !this.isInitialized) {
      return;
    }
    this.stopPolling();
    this.scheduleFastPolling();
    this.scheduleSlowPolling();
    this.adapter.log.debug(`Polling started for ${this.userDefinedName} (${this.deviceId}).`);
  }
  stopPolling() {
    if (this.updateFastDataTimer !== void 0) {
      this.adapter.clearTimeout(this.updateFastDataTimer);
      this.updateFastDataTimer = void 0;
    }
    if (this.updateSlowDataTimer !== void 0) {
      this.adapter.clearTimeout(this.updateSlowDataTimer);
      this.updateSlowDataTimer = void 0;
    }
  }
  scheduleFastPolling() {
    if (this.isUnloading || this.isDisabled || this.pollingSuspended || this.updateFastDataTimer !== void 0) {
      return;
    }
    this.updateFastDataTimer = this.adapter.setTimeout(() => {
      this.updateFastDataTimer = void 0;
      void this.updateFastData(true).catch((error) => {
        this.adapter.log.error(
          `Fast update failed for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }, this.pollInterval1 * 1e3);
  }
  scheduleSlowPolling() {
    if (this.isUnloading || this.isDisabled || this.pollingSuspended || this.updateSlowDataTimer !== void 0) {
      return;
    }
    this.updateSlowDataTimer = this.adapter.setTimeout(() => {
      this.updateSlowDataTimer = void 0;
      void this.updateSlowData(true).catch((error) => {
        this.adapter.log.error(
          `Slow update failed for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }, this.pollInterval2 * 1e3);
  }
  handleOperationModeForPolling(operationMode) {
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
  async getChildLock(skipIfBusy = false) {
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
  async getCloudCommunication(skipIfBusy = false) {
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
  async getCommercialLock(skipIfBusy = false) {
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
  async getControllerType(skipIfBusy = false) {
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
  async getControlStatus(skipIfBusy = false) {
    this.adapter.log.debug(`getControlStatus started for ${this.host}.`);
    const data = await this.callApi("/control-status", skipIfBusy);
    if (!data) {
      return;
    }
    if (this.isStateSupported("control-status.humidity")) {
      const humidity = typeof data.humidity === "number" && Number.isFinite(data.humidity) && data.humidity >= 0 && data.humidity <= 100 ? Math.round(data.humidity * 10) / 10 : void 0;
      if (humidity !== void 0) {
        this.setStateChanged("control-status.humidity", humidity);
      } else {
        this.adapter.log.debug(
          `control-status.humidity not updated for ${this.host}: invalid or missing API value.`
        );
      }
    }
    const ambientTemperature = typeof data.ambient_temperature === "number" ? Math.round(data.ambient_temperature * 10) / 10 : void 0;
    const connectedToCloud = typeof data.connected_to_cloud === "boolean" ? data.connected_to_cloud : void 0;
    const controlSignal = typeof data.control_signal === "number" ? data.control_signal : void 0;
    const currentPower = typeof data.current_power === "number" ? data.current_power : void 0;
    const lockActive = typeof data.lock_active === "string" ? data.lock_active : void 0;
    const openWindowActiveNow = typeof data.open_window_active_now === "string" ? data.open_window_active_now : void 0;
    const operationMode = typeof data.operation_mode === "string" ? data.operation_mode.replace(/^OFF$/i, "Off") : void 0;
    const rawAmbientTemperature = typeof data.raw_ambient_temperature === "number" ? Math.round(data.raw_ambient_temperature * 10) / 10 : void 0;
    const setTemperature = typeof data.set_temperature === "number" ? data.set_temperature : void 0;
    const switchedOn = typeof data.switched_on === "boolean" ? data.switched_on : void 0;
    const values = [
      ["control-status.ambient_temperature", ambientTemperature],
      ["control-status.connected_to_cloud", connectedToCloud],
      ["control-status.control_signal", controlSignal],
      ["control-status.current_power", currentPower],
      ["control-status.lock_active", lockActive],
      ["control-status.open_window_active_now", openWindowActiveNow],
      ["control-status.operation_mode", operationMode],
      ["control-status.raw_ambient_temperature", rawAmbientTemperature],
      ["control-status.set_temperature", setTemperature],
      ["control-status.switched_on", switchedOn]
    ];
    for (const [id, value] of values) {
      if (value !== void 0) {
        this.setStateChanged(id, value);
      } else {
        this.adapter.log.debug(`${id} not updated for ${this.host}: invalid or missing API value.`);
      }
    }
    if (operationMode !== void 0) {
      this.rememberThermostatMode(operationMode);
      this.handleOperationModeForPolling(operationMode);
    }
    this.adapter.log.debug(`Control status response processed for ${this.host}.`);
  }
  /**
   * Reads the non-repeatable timers and updates their active flag and JSON representation.
   *
   * @param skipIfBusy Skip the request when another API request is running.
   */
  async getNonRepeatableTimers(skipIfBusy = false) {
    this.adapter.log.debug(`getNonRepeatableTimers started for ${this.host}.`);
    const data = await this.callApi("/non-repeatable-timers", skipIfBusy);
    if (!data) {
      return;
    }
    if (typeof data.active === "boolean") {
      this.setStateChanged("settings.non_repeatable_timers.active", data.active);
    } else {
      this.adapter.log.debug(
        `Non-repeatable timers active flag not updated for ${this.host}: invalid or missing API value.`
      );
    }
    const timers = this.formatNonRepeatableTimers(data.non_repeatable_timers);
    if (timers !== void 0) {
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
  formatNonRepeatableTimers(value) {
    if (!Array.isArray(value) || value.length > 84) {
      this.adapter.log.debug(
        `Non-repeatable timers not updated for ${this.host}: invalid timer list or more than 84 entries.`
      );
      return void 0;
    }
    const formattedTimers = [];
    const usedTimestamps = /* @__PURE__ */ new Set();
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        this.adapter.log.debug(`Non-repeatable timers not updated for ${this.host}: invalid timer entry.`);
        return void 0;
      }
      const timer = entry;
      const name = timer.name;
      const timestamp = timer.timestamp;
      if (typeof name !== "string" || !NON_REPEATABLE_TIMER_TYPES.has(name) || typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < 0) {
        this.adapter.log.debug(`Non-repeatable timers not updated for ${this.host}: invalid timer values.`);
        return void 0;
      }
      if (usedTimestamps.has(timestamp)) {
        this.adapter.log.debug(`Non-repeatable timers not updated for ${this.host}: duplicate timestamp.`);
        return void 0;
      }
      usedTimestamps.add(timestamp);
      const time = (0, import_utils.formatTimestamp)(timestamp, "minutes");
      if (time === void 0) {
        this.adapter.log.debug(
          `Non-repeatable timers not updated for ${this.host}: timestamp conversion failed.`
        );
        return void 0;
      }
      formattedTimers.push({ time, type: name });
    }
    return JSON.stringify(formattedTimers);
  }
  async getOpenWindow(skipIfBusy = false) {
    this.adapter.log.debug(`getOpenWindow started for ${this.host}.`);
    const data = await this.callApi("/open-window", skipIfBusy);
    if (!data) {
      return;
    }
    const dropTemperatureThreshold = typeof data.drop_temperature_threshold === "number" ? data.drop_temperature_threshold : void 0;
    const dropTimeRange = typeof data.drop_time_range === "number" && Number.isInteger(data.drop_time_range) ? data.drop_time_range : void 0;
    const increaseTemperatureThreshold = typeof data.increase_temperature_threshold === "number" && Number.isInteger(data.increase_temperature_threshold) ? data.increase_temperature_threshold : void 0;
    const increaseTimeRange = typeof data.increase_time_range === "number" ? data.increase_time_range : void 0;
    const maxTime = typeof data.max_time === "number" ? data.max_time : void 0;
    if (typeof data.enabled !== "boolean" || dropTemperatureThreshold === void 0 || dropTimeRange === void 0 || increaseTemperatureThreshold === void 0 || increaseTimeRange === void 0 || maxTime === void 0) {
      this.adapter.log.debug(`Open window settings not updated for ${this.host}: invalid or missing API values.`);
      return;
    }
    const settings = {
      enabled: data.enabled,
      drop_temperature_threshold: dropTemperatureThreshold,
      drop_time_range: dropTimeRange,
      increase_temperature_threshold: increaseTemperatureThreshold,
      increase_time_range: increaseTimeRange,
      max_time: maxTime
    };
    this.openWindowSettings = settings;
    const values = [
      ["settings.open_window.enabled", settings.enabled],
      ["settings.open_window.drop_temperature_threshold", settings.drop_temperature_threshold],
      ["settings.open_window.drop_time_range", settings.drop_time_range],
      ["settings.open_window.increase_temperature_threshold", settings.increase_temperature_threshold],
      ["settings.open_window.increase_time_range", settings.increase_time_range],
      ["settings.open_window.max_time", settings.max_time]
    ];
    for (const [id, value] of values) {
      if (value !== void 0) {
        this.setStateChanged(id, value);
      } else {
        this.adapter.log.debug(`${id} not updated for ${this.host}: invalid or missing API value.`);
      }
    }
    this.adapter.log.debug(`Open window settings response processed for ${this.host}.`);
  }
  async getPidParameters(skipIfBusy = false) {
    this.adapter.log.debug(`getPidParameters started for ${this.host}.`);
    const data = await this.callApi("/pid-parameters", skipIfBusy);
    if (!data) {
      return;
    }
    const kp = typeof data.kp === "number" ? data.kp : void 0;
    const ki = typeof data.ki === "number" ? data.ki : void 0;
    const kd = typeof data.kd === "number" ? data.kd : void 0;
    const kdFilterN = typeof data.kd_filter_N === "number" ? data.kd_filter_N : void 0;
    const windupLimitPercentage = typeof data.windup_limit_percentage === "number" && data.windup_limit_percentage >= 0 && data.windup_limit_percentage <= 100 ? data.windup_limit_percentage : void 0;
    if (kp === void 0 || ki === void 0 || kd === void 0 || kdFilterN === void 0 || windupLimitPercentage === void 0) {
      this.adapter.log.debug(`PID parameters not updated for ${this.host}: invalid or missing API values.`);
      return;
    }
    const parameters = {
      kp,
      ki,
      kd,
      kd_filter_N: kdFilterN,
      windup_limit_percentage: windupLimitPercentage
    };
    this.pidParameters = parameters;
    const values = [
      ["settings.pid_parameters.kp", parameters.kp],
      ["settings.pid_parameters.ki", parameters.ki],
      ["settings.pid_parameters.kd", parameters.kd],
      ["settings.pid_parameters.kd_filter_N", parameters.kd_filter_N],
      ["settings.pid_parameters.windup_limit_percentage", parameters.windup_limit_percentage]
    ];
    for (const [id, value] of values) {
      if (value !== void 0) {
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
  async getPredictiveHeatingType(skipIfBusy = false) {
    this.adapter.log.debug(`getPredictiveHeatingType started for ${this.host}.`);
    const data = await this.callApi("/predictive-heating-type", skipIfBusy);
    if (!data) {
      return;
    }
    if (typeof data.predictive_heating_type === "string") {
      this.setStateChanged("settings.predictive_heating_type", data.predictive_heating_type);
    } else {
      this.adapter.log.debug(
        `Predictive heating type not updated for ${this.host}: invalid or missing API value.`
      );
    }
  }
  async getTemperatureCalibrationOffset(skipIfBusy = false) {
    this.adapter.log.debug(`getTemperatureCalibrationOffset started for ${this.host}.`);
    const data = await this.callApi("/temperature-calibration-offset", skipIfBusy);
    if (!data) {
      return;
    }
    if (typeof data.value === "number") {
      this.setStateChanged("settings.temperature_calibration_offset", data.value);
    } else {
      this.adapter.log.debug(
        `Temperature calibration offset not updated for ${this.host}: invalid or missing API value.`
      );
    }
  }
  /**
   * Reads all temperature presets from the Mill API.
   *
   * @param skipIfBusy - Whether the requests should be skipped if another API request is running.
   */
  async getTemperaturePresets(skipIfBusy = false) {
    for (const key of Object.keys(TEMPERATURE_PRESET_TYPES)) {
      await this.getTemperaturePreset(key, skipIfBusy);
    }
  }
  /**
   * Reads one temperature preset from the Mill API and updates its state.
   *
   * @param key - Temperature preset to read.
   * @param skipIfBusy - Whether the request should be skipped if another API request is running.
   */
  async getTemperaturePreset(key, skipIfBusy = false) {
    const type = TEMPERATURE_PRESET_TYPES[key];
    this.adapter.log.debug(`getTemperaturePreset started for ${type} on ${this.host}.`);
    const data = await this.callApi("/set-temperature", skipIfBusy, "GET", { type });
    if (!data) {
      return;
    }
    if (typeof data.value === "number") {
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
  async getTimezoneOffset(skipIfBusy = false) {
    var _a;
    if (this.timezoneOffsetSupport === "missing" /* Missing */ || this.timezoneOffsetSupport === "broken" /* Broken */) {
      return;
    }
    this.adapter.log.debug(`getTimezoneOffset started for ${this.host}.`);
    const failure = {};
    const data = await this.callApi("/timezone-offset", skipIfBusy, "GET", void 0, false, failure);
    const support = classifyTimezoneOffset(data, failure);
    if (support === "missing" /* Missing */ || support === "broken" /* Broken */) {
      this.timezoneOffsetSupport = support;
      const answer = [
        failure.httpStatus !== void 0 ? `HTTP ${failure.httpStatus}` : void 0,
        failure.apiStatus !== void 0 ? `status=${(0, import_utils.sanitizeLogMessage)(failure.apiStatus)}` : void 0
      ].filter(Boolean).join(", ");
      this.adapter.log.info(
        `Time-zone offset of ${this.userDefinedName} is ${support === "missing" /* Missing */ ? "not supported" : "not readable"} with firmware ${(0, import_utils.sanitizeLogMessage)((_a = this.firmwareVersion) != null ? _a : "unknown")} (${answer}); it is no longer polled until the firmware changes.`
      );
      return;
    }
    if (support === "unknown" /* Unknown */) {
      if (data) {
        this.adapter.log.debug(`Timezone offset not updated for ${this.host}: invalid or missing API value.`);
      }
      return;
    }
    this.timezoneOffsetSupport = "supported" /* Supported */;
    if (isValidTimezoneOffset(data == null ? void 0 : data.timezone_offset)) {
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
  async getVacationMode(skipIfBusy = false) {
    this.adapter.log.debug(`getVacationMode started for ${this.host}.`);
    const data = await this.callApi("/vacation-mode", skipIfBusy);
    if (!data) {
      return;
    }
    const startTimestamp = data.start_timestamp;
    const endTimestamp = data.end_timestamp;
    const isValidTimestamp = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    if (!isValidTimestamp(startTimestamp) || !isValidTimestamp(endTimestamp)) {
      this.adapter.log.debug(`Vacation mode not updated for ${this.host}: invalid or missing API values.`);
      return;
    }
    const start = startTimestamp === 0 ? null : (0, import_utils.formatTimestamp)(startTimestamp, "minutes");
    const end = endTimestamp === 0 ? null : (0, import_utils.formatTimestamp)(endTimestamp, "minutes");
    if (start === void 0 || end === void 0) {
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
  async getWeeklyProgram(skipIfBusy = false) {
    this.adapter.log.debug(`getWeeklyProgram started for ${this.host}.`);
    const data = await this.callApi("/weekly-program", skipIfBusy);
    if (!data) {
      return;
    }
    if (typeof data.active === "boolean") {
      this.setStateChanged("settings.weekly_program.active", data.active);
    } else {
      this.adapter.log.debug(
        `Weekly program active flag not updated for ${this.host}: invalid or missing API value.`
      );
    }
    const timers = this.formatWeeklyProgramTimers(data.timers);
    if (timers !== void 0) {
      this.setStateChanged("settings.weekly_program.timers", timers);
    }
  }
  /**
   * Validates and converts Mill weekly-program switching points to mill-local JSON.
   *
   * @param value Raw timers field from the Mill API response.
   * @returns JSON string, or undefined when the response is invalid.
   */
  formatWeeklyProgramTimers(value) {
    if (!Array.isArray(value)) {
      this.adapter.log.debug(`Weekly program timers not updated for ${this.host}: invalid or missing API value.`);
      return void 0;
    }
    const formattedTimers = [];
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        this.adapter.log.debug(`Weekly program timers not updated for ${this.host}: invalid timer entry.`);
        return void 0;
      }
      const timer = entry;
      const name = timer.name;
      const timestamp = timer.timestamp;
      if (typeof name !== "string" || !WEEKLY_PROGRAM_TEMPERATURE_TYPES.has(name) || typeof timestamp !== "number" || !Number.isInteger(timestamp) || timestamp < 0 || timestamp >= 7 * 24 * 60) {
        this.adapter.log.debug(`Weekly program timers not updated for ${this.host}: invalid timer values.`);
        return void 0;
      }
      const day = WEEKLY_PROGRAM_DAYS[Math.floor(timestamp / (24 * 60))];
      const minutesOfDay = timestamp % (24 * 60);
      const hours = Math.floor(minutesOfDay / 60);
      const minutes = minutesOfDay % 60;
      formattedTimers.push({
        day,
        time: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`,
        type: name
      });
    }
    return JSON.stringify(formattedTimers);
  }
  async getHeatingLevelPercentage(skipIfBusy = false) {
    this.adapter.log.debug(`getHeatingLevelPercentage started for ${this.host}.`);
    const data = await this.callApi("/oil-heater-power", skipIfBusy);
    if (!data) {
      return;
    }
    const level = readHeatingLevelPercentage(data);
    if (level !== void 0) {
      this.setStateChanged("settings.heating_level_percentage", level);
    } else {
      this.adapter.log.debug(`Oil heater power not updated for ${this.host}: invalid or missing API value.`);
    }
  }
  async getLimitedHeatingPower(skipIfBusy = false) {
    this.adapter.log.debug(`getLimitedHeatingPower started for ${this.host}.`);
    const data = await this.callApi("/limited-heating-power", skipIfBusy);
    if (!data) {
      return;
    }
    if (typeof data.limited_heating_power === "number") {
      this.setStateChanged("settings.limited_heating_power", data.limited_heating_power);
    } else {
      this.adapter.log.debug(`Limited heating power not updated for ${this.host}: invalid or missing API value.`);
    }
  }
  async getAdditionalMode(skipIfBusy = false) {
    this.adapter.log.debug(`getAdditionalMode started for ${this.host}.`);
    const data = await this.callApi("/additional-socket-mode", skipIfBusy);
    if (!data) {
      return;
    }
    const additionalMode = typeof data.additional_mode === "number" && Number.isInteger(data.additional_mode) && data.additional_mode >= 0 && data.additional_mode <= 4 ? data.additional_mode : void 0;
    if (additionalMode !== void 0) {
      this.setStateChanged("settings.additional_mode", additionalMode);
    } else {
      this.adapter.log.debug(`Additional mode not updated for ${this.host}: invalid or missing API value.`);
    }
  }
  async setChildLock(value) {
    const data = await this.callApi("/child-lock", false, "POST", { value });
    if (!data) {
      this.adapter.log.error(`Failed to set child lock for ${this.userDefinedName} to ${value}.`);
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
  async setCloudCommunication(value) {
    const data = await this.callApi("/cloud-communication", false, "POST", { value });
    if (!data) {
      this.adapter.log.error(`Failed to set cloud communication for ${this.userDefinedName} to ${value}.`);
      return;
    }
    this.setStateChanged("system.cloud_communication", value);
    this.adapter.log.info(
      `Cloud communication setting updated for ${this.userDefinedName}. A device reboot is required to apply the change.`
    );
  }
  async setCommercialLock(value) {
    const data = await this.callApi("/commercial-lock", false, "POST", { value });
    if (!data) {
      this.adapter.log.error(`Failed to set commercial lock for ${this.userDefinedName} to ${value}.`);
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
  async setControllerType(value) {
    const validTypes = ["pid", "hysteresis_or_slow_pid"];
    if (!validTypes.includes(value)) {
      this.adapter.log.warn(
        `Invalid controller type for ${this.userDefinedName}: "${(0, import_utils.sanitizeLogMessage)(value)}".`
      );
      return;
    }
    const data = await this.callApi("/controller-type", false, "POST", {
      regulator_type: value
    });
    if (!data) {
      this.adapter.log.error(`Failed to set controller type for ${this.userDefinedName} to "${value}".`);
      return;
    }
    this.setStateChanged("settings.controller_type", value);
    await this.getControllerType();
  }
  async setCustomName(value) {
    if (typeof value !== "string" || !value.trim() || value.trim().length > 32) {
      this.adapter.log.warn(`Invalid custom name for ${this.userDefinedName}: "${(0, import_utils.sanitizeLogMessage)(value)}".`);
      return;
    }
    const data = await this.callApi("/set-custom-name", false, "POST", { device_name: value.trim() });
    if (!data) {
      this.adapter.log.error(
        `Failed to set custom name for ${this.userDefinedName} to "${(0, import_utils.sanitizeLogMessage)(value)}".`
      );
      return;
    }
    this.setStateChanged("status.custom_name", value.trim());
    await this.updateSlowData();
  }
  async setOpenWindowSetting(key, value) {
    const stateId = this.getStateId(`settings.open_window.${key}`);
    const isIntegerSetting = key === "drop_time_range" || key === "increase_temperature_threshold";
    if (key === "enabled") {
      if (typeof value !== "boolean") {
        this.adapter.log.warn(`Invalid value for ${stateId}: expected a boolean.`);
        return;
      }
    } else {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        this.adapter.log.warn(`Invalid value for ${stateId}: expected a number.`);
        return;
      }
      if (isIntegerSetting && !Number.isInteger(value)) {
        this.adapter.log.warn(`Invalid value for ${stateId}: expected an integer.`);
        return;
      }
    }
    if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
      return;
    }
    try {
      if (!this.openWindowSettings) {
        await this.getOpenWindow();
      }
      if (!this.openWindowSettings) {
        this.adapter.log.error(
          `Cannot set open window setting for ${this.userDefinedName}: current configuration is unavailable.`
        );
        return;
      }
      const updated = await this.apiMutex.runExclusive(async () => {
        if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
          return false;
        }
        const currentSettings = this.openWindowSettings;
        if (!currentSettings) {
          return false;
        }
        const nextSettings = {
          ...currentSettings,
          [key]: value
        };
        const data = await this.performApiRequest("/open-window", "POST", nextSettings);
        if (!data) {
          this.adapter.log.error(`Failed to set open window setting ${key} for ${this.userDefinedName}.`);
          return false;
        }
        this.openWindowSettings = nextSettings;
        this.setStateChanged(`settings.open_window.${key}`, value);
        return true;
      });
      if (updated) {
        await this.getOpenWindow();
      }
    } catch (error) {
      if (error === import_async_mutex.E_CANCELED) {
        this.adapter.log.debug(`Open window write canceled for ${this.userDefinedName} during shutdown.`);
        return;
      }
      this.adapter.log.error(
        `Error setting open window configuration for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  /**
   * Sets the predictive heating type through the Mill API.
   *
   * @param value - Predictive heating type to set.
   */
  async setPredictiveHeatingType(value) {
    const validTypes = ["Off", "Simple", "Advanced"];
    if (!validTypes.includes(value)) {
      this.adapter.log.warn(
        `Invalid predictive heating type for ${this.userDefinedName}: "${(0, import_utils.sanitizeLogMessage)(value)}".`
      );
      return;
    }
    const data = await this.callApi("/predictive-heating-type", false, "POST", {
      predictive_heating_type: value
    });
    if (!data) {
      this.adapter.log.error(
        `Failed to set predictive heating type for ${this.userDefinedName} to "${(0, import_utils.sanitizeLogMessage)(value)}".`
      );
      return;
    }
    this.setStateChanged("settings.predictive_heating_type", value);
    await this.getPredictiveHeatingType();
  }
  /**
   * Updates a PID parameter and sends the complete parameter set to the Mill API.
   *
   * @param key - PID parameter to update.
   * @param value - New parameter value.
   */
  async setPidParameter(key, value) {
    if (detectDeviceType(this.modelName) !== "Panel" /* Panel */) {
      this.adapter.log.warn(`PID parameter can only be set for panel heaters (${this.userDefinedName}).`);
      return;
    }
    const stateId = this.getStateId(`settings.pid_parameters.${key}`);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      this.adapter.log.warn(`Invalid value for ${stateId}: expected a finite non-negative number.`);
      return;
    }
    if (key === "windup_limit_percentage" && value > 100) {
      this.adapter.log.warn(`Invalid value for ${stateId}: expected a value between 0 and 100.`);
      return;
    }
    if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
      return;
    }
    try {
      if (!this.pidParameters) {
        await this.getPidParameters();
      }
      if (!this.pidParameters) {
        this.adapter.log.error(
          `Cannot set PID parameter for ${this.userDefinedName}: current configuration is unavailable.`
        );
        return;
      }
      const updated = await this.apiMutex.runExclusive(async () => {
        if (this.isUnloading || this.isDisabled || this.apiRequestsPaused) {
          return false;
        }
        const currentParameters = this.pidParameters;
        if (!currentParameters) {
          return false;
        }
        const nextParameters = {
          ...currentParameters,
          [key]: value
        };
        const data = await this.performApiRequest("/pid-parameters", "POST", nextParameters);
        if (!data) {
          this.adapter.log.error(`Failed to set PID parameter ${key} for ${this.userDefinedName}.`);
          return false;
        }
        this.pidParameters = nextParameters;
        this.setStateChanged(`settings.pid_parameters.${key}`, value);
        return true;
      });
      if (updated) {
        await this.getPidParameters();
      }
    } catch (error) {
      if (error === import_async_mutex.E_CANCELED) {
        this.adapter.log.debug(`PID parameter write canceled for ${this.userDefinedName} during shutdown.`);
        return;
      }
      this.adapter.log.error(
        `Error setting PID parameter for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  /**
   * Reboots the heater control MCU.
   * The API sends its response after the reboot has been performed.
   */
  async setReboot() {
    this.adapter.log.info(`Rebooting heater controller for ${this.userDefinedName}.`);
    const data = await this.callApi("/reboot", false, "POST", void 0, true);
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
  async setNonRepeatableTimers(value) {
    const rejectValue = async (reason) => {
      this.adapter.log.warn(`Invalid non-repeatable timers for ${this.userDefinedName}: ${reason}.`);
      await this.getNonRepeatableTimers();
    };
    let parsed;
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
    const timers = [];
    const usedTimestamps = /* @__PURE__ */ new Set();
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        await rejectValue("each timer must be an object");
        return;
      }
      const timer = entry;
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
        await rejectValue(`invalid timer type "${(0, import_utils.sanitizeLogMessage)(String(type))}"`);
        return;
      }
      const timestamp = (0, import_utils.parseLocalDateTime)(time, "minutes");
      if (timestamp === void 0 || timestamp < 0) {
        await rejectValue(`invalid timer date/time "${(0, import_utils.sanitizeLogMessage)(time)}"`);
        return;
      }
      if (usedTimestamps.has(timestamp)) {
        await rejectValue(`duplicate timer time "${(0, import_utils.sanitizeLogMessage)(time)}"`);
        return;
      }
      usedTimestamps.add(timestamp);
      timers.push({
        value_type: type,
        time: timestamp
      });
    }
    timers.sort((a, b) => a.time - b.time);
    const data = await this.callApi("/non-repeatable-timers", false, "POST", {
      non_repeatable_timers: timers
    });
    if (!data) {
      this.adapter.log.error(`Failed to set non-repeatable timers for ${this.userDefinedName}.`);
      await this.getNonRepeatableTimers();
      return;
    }
    await this.getNonRepeatableTimers();
  }
  async setOperationMode(value) {
    const validModes = ["Off", "Weekly program", "Independent device", "Control individually"];
    if (!validModes.includes(value)) {
      this.adapter.log.warn(
        `Invalid operation mode for ${this.userDefinedName}: "${(0, import_utils.sanitizeLogMessage)(value)}".`
      );
      return;
    }
    const data = await this.callApi("/operation-mode", false, "POST", { mode: value });
    if (!data) {
      this.adapter.log.error(
        `Failed to set operation mode for ${this.userDefinedName} to "${(0, import_utils.sanitizeLogMessage)(value)}".`
      );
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
  rememberThermostatMode(mode) {
    if (!(0, import_deviceManagement.isThermostatMode)(mode)) {
      return;
    }
    this.lastThermostatModeValue = mode;
    if (mode === this.storedThermostatMode || !this.deviceId || this.isUnloading) {
      return;
    }
    const deviceId = this.deviceId;
    this.storedThermostatMode = mode;
    this.adapter.extendObject(deviceId, { native: { lastThermostatMode: mode } }).catch((error) => {
      if (this.deviceId === deviceId && this.storedThermostatMode === mode) {
        this.storedThermostatMode = void 0;
      }
      this.adapter.log.warn(
        `Failed to store the thermostat mode for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }
  /** Reads the last thermostat mode stored in the device object, before the first status update needs it. */
  async loadThermostatMode() {
    var _a;
    if (!this.deviceId) {
      return;
    }
    let stored;
    try {
      const object = await this.adapter.getObjectAsync(this.deviceId);
      stored = (_a = object == null ? void 0 : object.native) == null ? void 0 : _a.lastThermostatMode;
    } catch (error) {
      this.adapter.log.debug(
        `Stored thermostat mode not readable for ${this.userDefinedName}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    this.storedThermostatMode = (0, import_deviceManagement.isThermostatMode)(stored) ? stored : void 0;
    this.lastThermostatModeValue = this.storedThermostatMode;
  }
  async setTemperature(value) {
    if (!Number.isFinite(value) || value < 5 || value > 35) {
      this.adapter.log.warn(`Invalid temperature for ${this.userDefinedName}: ${value} \xB0C (allowed: 5-35 \xB0C).`);
      return;
    }
    const data = await this.callApi("/set-temperature", false, "POST", { type: "Normal", value });
    if (!data) {
      this.adapter.log.error(`Failed to set temperature for ${this.userDefinedName} to ${value} \xB0C.`);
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
  async setTemperaturePreset(key, value) {
    if (!Number.isFinite(value) || value < 5 || value > 35) {
      this.adapter.log.warn(`Invalid temperature for ${this.userDefinedName}: ${value} \xB0C (allowed: 5-35 \xB0C).`);
      return;
    }
    const type = TEMPERATURE_PRESET_TYPES[key];
    const data = await this.callApi("/set-temperature", false, "POST", {
      type,
      value
    });
    if (!data) {
      this.adapter.log.error(`Failed to set ${type} temperature for ${this.userDefinedName} to ${value} \xB0C.`);
      return;
    }
    this.setStateChanged(`settings.temperature.${key}`, value);
    await this.getTemperaturePreset(key);
  }
  async setTimezoneOffset(value) {
    var _a;
    if (!Number.isInteger(value) || value < -840 || value > 720) {
      this.adapter.log.warn(
        `Invalid timezone offset for ${this.userDefinedName}: ${value} minutes (allowed: -840 to +720).`
      );
      return;
    }
    if (this.timezoneOffsetSupport === "unknown" /* Unknown */) {
      await this.getTimezoneOffset();
    }
    if (this.timezoneOffsetSupport !== "supported" /* Supported */) {
      this.adapter.log.warn(
        `Timezone offset of ${this.userDefinedName} not set: the device returns no valid time-zone offset (firmware ${(0, import_utils.sanitizeLogMessage)((_a = this.firmwareVersion) != null ? _a : "unknown")}).`
      );
      return;
    }
    const data = await this.callApi("/timezone-offset", false, "POST", { timezone_offset: value });
    if (!data) {
      this.adapter.log.error(`Failed to set timezone offset for ${this.userDefinedName} to ${value} minutes.`);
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
  async setVacationMode(value) {
    const rejectValue = async (reason) => {
      this.adapter.log.warn(`Invalid vacation mode for ${this.userDefinedName}: ${reason}.`);
      await this.getVacationMode();
    };
    let period;
    if (value === "reset") {
      period = { start: null, end: null };
    } else {
      let parsed;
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
      const data2 = parsed;
      if (Object.keys(data2).length !== 2 || !("start" in data2) || !("end" in data2)) {
        await rejectValue("expected exactly start and end.");
        return;
      }
      const start = data2.start;
      const end = data2.end;
      if (start !== null && typeof start !== "string" || end !== null && typeof end !== "string") {
        await rejectValue("start and end must be date/time strings or null.");
        return;
      }
      period = { start, end };
    }
    const startTimestamp = period.start === null ? 0 : (0, import_utils.parseLocalDateTime)(period.start, "minutes");
    const endTimestamp = period.end === null ? 0 : (0, import_utils.parseLocalDateTime)(period.end, "minutes");
    if (startTimestamp === void 0 || endTimestamp === void 0 || startTimestamp > 0 && endTimestamp > 0 && endTimestamp <= startTimestamp) {
      await rejectValue("invalid date format or start/end order.");
      return;
    }
    const data = await this.callApi("/vacation-mode", false, "POST", {
      start_timestamp: startTimestamp,
      end_timestamp: endTimestamp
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
  async setWeeklyProgram(value) {
    const rejectValue = async (reason) => {
      this.adapter.log.warn(`Invalid weekly program for ${this.userDefinedName}: ${reason}.`);
      await this.getWeeklyProgram();
    };
    let parsed;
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
      await rejectValue("maximum of 84 switching points allowed");
      return;
    }
    const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const temperatureTypes = ["Comfort", "Sleep", "Away", "Normal", "Off", "AlwaysHeating"];
    const timers = [];
    const usedTimestamps = /* @__PURE__ */ new Set();
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        await rejectValue("each entry must be an object");
        return;
      }
      const timer = entry;
      const { day, time, type } = timer;
      if (typeof day !== "string" || !days.includes(day)) {
        await rejectValue(`invalid day "${(0, import_utils.sanitizeLogMessage)(String(day))}"`);
        return;
      }
      if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        await rejectValue(`invalid time "${(0, import_utils.sanitizeLogMessage)(String(time))}"`);
        return;
      }
      if (typeof type !== "string" || !temperatureTypes.includes(type)) {
        await rejectValue(`invalid temperature type "${(0, import_utils.sanitizeLogMessage)(String(type))}"`);
        return;
      }
      const [hours, minutes] = time.split(":").map(Number);
      const timestamp = days.indexOf(day) * 1440 + hours * 60 + minutes;
      if (usedTimestamps.has(timestamp)) {
        await rejectValue(`duplicate switching time ${day} ${time}`);
        return;
      }
      usedTimestamps.add(timestamp);
      timers.push({ name: type, timestamp });
    }
    timers.sort((a, b) => a.timestamp - b.timestamp);
    const data = await this.callApi("/weekly-program", false, "POST", { timers });
    if (!data) {
      this.adapter.log.error(`Failed to set weekly program for ${this.userDefinedName}.`);
      await this.getWeeklyProgram();
      return;
    }
    await this.getWeeklyProgram();
  }
  async setHeatingLevelPercentage(value) {
    if (detectDeviceType(this.modelName) !== "Oil" /* Oil */) {
      this.adapter.log.warn(
        `Heating level percentage can only be set for oil heaters (${this.userDefinedName}).`
      );
      return;
    }
    if (value !== 40 && value !== 60 && value !== 100) {
      this.adapter.log.warn(
        `Invalid heating level percentage for ${this.userDefinedName}: ${value}. Allowed values are 40, 60 or 100.`
      );
      return;
    }
    const data = await this.callApi("/oil-heater-power", false, "POST", { heating_level_percentage: value });
    if (!data) {
      this.adapter.log.error(`Failed to set heating level percentage for ${this.userDefinedName} to ${value}%.`);
      return;
    }
    this.setStateChanged("settings.heating_level_percentage", value);
    await this.updateFastData();
  }
  async setLimitedHeatingPower(value) {
    if (detectDeviceType(this.modelName) !== "Panel" /* Panel */) {
      this.adapter.log.warn(`Limited heating power can only be set for panel heaters (${this.userDefinedName}).`);
      return;
    }
    if (!Number.isInteger(value) || value < 10 || value > 100) {
      this.adapter.log.warn(
        `Invalid limited heating power for ${this.userDefinedName}: ${value}. Allowed values are 10 to 100.`
      );
      return;
    }
    const data = await this.callApi("/limited-heating-power", false, "POST", { limited_heating_power: value });
    if (!data) {
      this.adapter.log.error(`Failed to set limited heating power for ${this.userDefinedName} to ${value}%.`);
      return;
    }
    this.setStateChanged("settings.limited_heating_power", value);
    await this.updateFastData();
  }
  async setAdditionalMode(value) {
    if (detectDeviceType(this.modelName) !== "Wi-Fi Socket" /* WiFiSocket */) {
      this.adapter.log.warn(`Additional mode can only be set for socket heaters (${this.userDefinedName}).`);
      return;
    }
    if (!Number.isInteger(value) || value < 0 || value > 4) {
      this.adapter.log.warn(
        `Invalid additional mode for ${this.userDefinedName}: ${value}. Allowed values are 0 to 4.`
      );
      return;
    }
    const data = await this.callApi("/additional-socket-mode", false, "POST", { additional_mode: value });
    if (!data) {
      this.adapter.log.error(`Failed to set additional mode for ${this.userDefinedName} to ${value}.`);
      return;
    }
    this.setStateChanged("settings.additional_mode", value);
    await this.updateFastData();
  }
  async setTemperatureCalibrationOffset(value) {
    if (!Number.isFinite(value) || value < -30 || value > 30) {
      this.adapter.log.warn(
        `Invalid temperature calibration offset for ${this.userDefinedName}: ${value} \xB0C (allowed: -30 - +30 \xB0C).`
      );
      return;
    }
    const data = await this.callApi("/temperature-calibration-offset", false, "POST", { value });
    if (!data) {
      this.adapter.log.error(
        `Failed to set temperature calibration offset for ${this.userDefinedName} to ${value} \xB0C.`
      );
      return;
    }
    this.setStateChanged("settings.temperature_calibration_offset", value);
    await this.updateFastData();
    await this.updateSlowData();
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  MillDeviceType,
  MillHeaterDevice,
  TIMEZONE_OFFSET_NOT_SET,
  TimezoneOffsetSupport,
  classifyTimezoneOffset,
  detectDeviceType,
  isValidTimezoneOffset,
  normalizeMacAddress,
  readHeatingLevelPercentage
});
//# sourceMappingURL=millHeaterDevice.js.map
