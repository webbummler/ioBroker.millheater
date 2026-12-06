"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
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
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var deviceManagement_exports = {};
__export(deviceManagement_exports, {
  DEFAULT_ON_MODE: () => DEFAULT_ON_MODE,
  MODE_OFF: () => MODE_OFF,
  MODE_OPTIONS: () => MODE_OPTIONS,
  MillDeviceManagement: () => MillDeviceManagement,
  POWER_TOGGLE: () => POWER_TOGGLE,
  THERMOSTAT_MODES: () => THERMOSTAT_MODES,
  buildCard: () => buildCard,
  heatingSource: () => heatingSource,
  isThermostatMode: () => isThermostatMode,
  numberLineHtml: () => numberLineHtml,
  question: () => question,
  toggleTarget: () => toggleTarget
});
module.exports = __toCommonJS(deviceManagement_exports);
var import_dm_utils = require("@iobroker/dm-utils");
var import_dmTexts = require("./dmTexts");
const MODE_OFF = "Off";
const THERMOSTAT_MODES = ["Control individually", "Weekly program", "Independent device"];
function isThermostatMode(mode) {
  return typeof mode === "string" && THERMOSTAT_MODES.includes(mode);
}
const DEFAULT_ON_MODE = "Control individually";
const SLIDER_MODE = "Control individually";
const POWER_TOGGLE = "powerToggle";
const SLIDER_DELAY_MS = 1e3;
const DECIMAL_COMMA = ["de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk"];
const S = {
  connection: "info.connection",
  deviceType: "info.deviceType",
  modelName: "status.name",
  operationKey: "status.operation_key",
  ambientTemperature: "control-status.ambient_temperature",
  controlSignal: "control-status.control_signal",
  currentPower: "control-status.current_power",
  openWindow: "control-status.open_window_active_now",
  operationMode: "control-status.operation_mode",
  setTemperature: "control-status.set_temperature",
  heatingLevel: "settings.heating_level_percentage"
};
const MODEL_KEYWORDS = [
  ["socket", "controlSignalOrPower"],
  ["oil", "power"],
  ["panel", "controlSignal"],
  ["storage", "controlSignal"],
  ["convect", "controlSignalOrPower"]
];
const DEVICE_TYPE_SOURCES = {
  Oil: "power",
  Panel: "controlSignal",
  "Wi-Fi Socket": "controlSignalOrPower",
  Convection: "controlSignalOrPower"
};
function heatingSource(modelName, deviceType) {
  var _a;
  const name = (_a = modelName == null ? void 0 : modelName.toLowerCase()) != null ? _a : "";
  const match = MODEL_KEYWORDS.find(([keyword]) => name.includes(keyword));
  if (match) {
    return match[1];
  }
  return deviceType && DEVICE_TYPE_SOURCES[deviceType] || "controlSignal";
}
const svgIcon = (body, color) => `data:image/svg+xml;base64,${Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${color}">${body}</svg>`
).toString("base64")}`;
const POWER = '<path d="M16.56,5.44L15.11,6.89C16.84,7.94 18,9.83 18,12A6,6 0 0,1 12,18A6,6 0 0,1 6,12C6,9.83 7.16,7.94 8.88,6.88L7.44,5.44C5.36,6.88 4,9.28 4,12A8,8 0 0,0 12,20A8,8 0 0,0 20,12C20,9.28 18.64,6.88 16.56,5.44M13,3H11V13H13"/>';
const FIRE = '<path d="M17.66 11.2C17.43 10.9 17.15 10.64 16.89 10.38C16.22 9.78 15.46 9.35 14.82 8.72C13.33 7.26 13 4.85 13.95 3C13 3.23 12.17 3.75 11.46 4.32C8.87 6.4 7.85 10.07 9.07 13.22C9.11 13.32 9.15 13.42 9.15 13.55C9.15 13.77 9 13.97 8.8 14.05C8.57 14.15 8.33 14.09 8.14 13.93C8.08 13.88 8.04 13.83 8 13.76C6.87 12.33 6.69 10.28 7.45 8.64C5.78 10 4.87 12.3 5 14.47C5.06 14.97 5.12 15.47 5.29 15.97C5.43 16.57 5.7 17.17 6 17.7C7.08 19.43 8.95 20.67 10.96 20.92C13.1 21.19 15.39 20.8 17.03 19.32C18.86 17.66 19.5 15 18.56 12.72L18.43 12.46C18.22 12 17.66 11.2 17.66 11.2Z"/>';
const WINDOW = '<path fill-rule="evenodd" d="M4 3h16v18H4zm2 2v6h5V5zm7 0v6h5V5zm-7 8v6h5v-6zm7 0v6h5v-6z"/>';
const ORANGE = "#f57c00";
const GREY = "#8a8a8a";
const ICON_ON = svgIcon(POWER, ORANGE);
const ICON_OFF = svgIcon(POWER, GREY);
const ICON_FIRE = svgIcon(FIRE, ORANGE);
const ICON_FIRE_OFF = svgIcon(FIRE, GREY);
const ICON_WINDOW = svgIcon(WINDOW, ORANGE);
const ICON_WINDOW_OFF = svgIcon(WINDOW, GREY);
const MODE_OPTIONS = [...THERMOSTAT_MODES, MODE_OFF].map((value) => ({
  value,
  label: import_dmTexts.DM_TEXTS[value]
}));
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function numberLineHtml(label, unit, digits) {
  const html = (lang, text) => {
    const value = `Number(_states.v?.val).toFixed(${digits})${DECIMAL_COMMA.includes(lang) ? ".replace('.', ',')" : ""}`;
    return `<div style="display:flex;align-items:center;justify-content:space-between;width:100%;gap:8px;font-size:1rem"><div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(text)}</div><div style="display:flex;align-items:baseline;gap:4px;white-space:nowrap"><span>\${${value}}</span><span style="opacity:0.7;font-size:smaller">${escapeHtml(unit)}</span></div></div>`;
  };
  return Object.fromEntries(Object.entries(label).map(([lang, text]) => [lang, html(lang, text)]));
}
function toggleTarget(mode, lastThermostatMode) {
  if (typeof mode !== "string" || mode === "") {
    return void 0;
  }
  if (mode !== MODE_OFF) {
    return MODE_OFF;
  }
  return isThermostatMode(lastThermostatMode) ? lastThermostatMode : DEFAULT_ON_MODE;
}
const question = (texts, name, mode) => Object.fromEntries(
  Object.entries(texts).map(([lang, text]) => {
    var _a;
    return [
      lang,
      text.replace("{name}", name).replace("{mode}", mode ? (_a = mode[lang]) != null ? _a : mode.en : "")
    ];
  })
);
function buildCard(p) {
  var _a, _b, _c;
  const icon = p.deviceType === "Wi-Fi Socket" ? "socket" : "thermostat";
  if (!p.objectId) {
    return { id: p.deviceId, name: p.fallbackName, icon, status: "disconnected" };
  }
  const full = (rel) => `${p.namespace}.${p.objectId}.${rel}`;
  const has = (rel) => !!p.objects[rel];
  const writable = (rel) => {
    var _a2;
    const common = (_a2 = p.objects[rel]) == null ? void 0 : _a2.common;
    return (common == null ? void 0 : common.write) === true;
  };
  const status = {};
  if (has(S.connection)) {
    status.connection = { stateId: full(S.connection), mapping: { true: "connected", false: "disconnected" } };
  }
  if (has(S.operationKey)) {
    status.warning = { stateId: full(S.operationKey) };
  }
  const indicators = [];
  const actions = [];
  if (has(S.operationMode)) {
    const canSwitch = writable(S.operationMode);
    const off = { icon: ICON_OFF, text: import_dmTexts.DM_TEXTS.Off, tooltip: canSwitch ? import_dmTexts.DM_TEXTS["Switch on"] : import_dmTexts.DM_TEXTS.Off };
    const on = { icon: ICON_ON, text: import_dmTexts.DM_TEXTS.On, tooltip: canSwitch ? import_dmTexts.DM_TEXTS["Switch off"] : import_dmTexts.DM_TEXTS.On };
    const toggle = {
      id: "power",
      value: { stateId: full(S.operationMode) },
      // "Off" stays visible: then the toggle shows "Off"
      hideIfEmpty: false,
      levels: [{ value: MODE_OFF, ...off }, on],
      ...off,
      order: 10
    };
    if (canSwitch) {
      toggle.actionId = POWER_TOGGLE;
      const toggleHandler = p.toggle;
      actions.push({
        id: POWER_TOGGLE,
        icon: ICON_OFF,
        description: import_dmTexts.DM_TEXTS["Switch on"],
        handler: toggleHandler ? (_deviceId, context) => toggleHandler(context) : () => ({ refresh: "none" })
      });
    }
    indicators.push(toggle);
  }
  const source = heatingSource(p.modelName, p.deviceType);
  const controlSignalMissing = !has(S.controlSignal) || p.controlSignal !== void 0 && !(typeof p.controlSignal === "number" && isFinite(p.controlSignal));
  const useControlSignal = has(S.controlSignal) && (source === "controlSignal" || source === "controlSignalOrPower" && !controlSignalMissing);
  if (useControlSignal) {
    indicators.push({
      id: "heating",
      value: { stateId: full(S.controlSignal) },
      icon: ICON_FIRE,
      showValue: true,
      unit: "%",
      hideIfEmpty: false,
      // The icons carry their colour (data URLs), so every level brings its own icon.
      levels: [
        { max: 0, icon: ICON_FIRE_OFF, color: "inactive", tooltip: import_dmTexts.DM_TEXTS["Not heating"] },
        { icon: ICON_FIRE, color: ORANGE, tooltip: import_dmTexts.DM_TEXTS.Heating }
      ],
      tooltip: import_dmTexts.DM_TEXTS.Heating,
      label: import_dmTexts.DM_TEXTS.Heating,
      order: 20
    });
  } else if (source !== "controlSignal" && has(S.currentPower)) {
    indicators.push({
      id: "heating",
      value: { stateId: full(S.currentPower) },
      icon: ICON_FIRE,
      hideIfEmpty: false,
      levels: [
        { max: 0, icon: ICON_FIRE_OFF, color: "inactive", tooltip: import_dmTexts.DM_TEXTS["Not heating"] },
        { icon: ICON_FIRE, color: ORANGE, tooltip: import_dmTexts.DM_TEXTS.Heating }
      ],
      tooltip: import_dmTexts.DM_TEXTS.Heating,
      label: import_dmTexts.DM_TEXTS.Heating,
      order: 20
    });
  }
  if (has(S.openWindow)) {
    indicators.push({
      id: "openWindow",
      value: { stateId: full(S.openWindow) },
      icon: ICON_WINDOW,
      // Orange with text only while an open window is detected; grey otherwise. The state is a text that
      // is never empty, so the indicator cannot hide itself; the user can hide it in the toolbar.
      levels: [
        {
          value: "Enabled active now",
          icon: ICON_WINDOW,
          color: "warning",
          text: import_dmTexts.DM_TEXTS["Open window"],
          tooltip: import_dmTexts.DM_TEXTS["Open window detected"]
        },
        {
          value: "Enabled not active now",
          icon: ICON_WINDOW_OFF,
          color: "inactive",
          tooltip: import_dmTexts.DM_TEXTS["Open window detection active"]
        },
        { icon: ICON_WINDOW_OFF, color: "inactive", tooltip: import_dmTexts.DM_TEXTS["Open window detection off"] }
      ],
      tooltip: import_dmTexts.DM_TEXTS["Open window"],
      label: import_dmTexts.DM_TEXTS["Open window"],
      configurable: true,
      order: 30
    });
  }
  const items = {};
  const numberLine = (key, rel, label, unit, digits) => {
    if (!has(rel)) {
      return;
    }
    items[key] = {
      type: "staticText",
      format: "html",
      // func: pattern per language - only like this the admin evaluates ${...} in a language object
      text: { func: numberLineHtml(label, unit, digits) },
      dependsOnStates: { v: full(rel) },
      hidden: "!(typeof _states.v?.val === 'number' && isFinite(_states.v.val))",
      xs: 12
    };
  };
  numberLine("temperature", S.ambientTemperature, import_dmTexts.DM_TEXTS["Room temperature"], "\xB0C", 1);
  if (has(S.operationMode)) {
    items.operationMode = {
      type: "state",
      oid: full(S.operationMode),
      foreign: true,
      label: import_dmTexts.DM_TEXTS["Operation mode"],
      control: "select",
      options: MODE_OPTIONS,
      readOnly: !writable(S.operationMode),
      xs: 12
    };
  }
  numberLine("targetTemperature", S.setTemperature, import_dmTexts.DM_TEXTS["Target temperature"], "\xB0C", 1);
  if (has(S.setTemperature)) {
    items.targetTemperature.hidden = "!(typeof _states.v?.val === 'number' && isFinite(_states.v.val) && _states.v.val >= 5)";
  }
  if (writable(S.setTemperature) && has(S.operationMode)) {
    const common = (_a = p.objects[S.setTemperature]) == null ? void 0 : _a.common;
    items.targetSlider = {
      type: "state",
      oid: full(S.setTemperature),
      foreign: true,
      label: "",
      control: "slider",
      min: (_b = common == null ? void 0 : common.min) != null ? _b : 5,
      max: (_c = common == null ? void 0 : common.max) != null ? _c : 35,
      step: 0.5,
      unit: "\xB0C",
      digits: 1,
      controlDelay: SLIDER_DELAY_MS,
      // The slider writes the "Normal" temperature. Only in "Control individually" this is the
      // temperature the device regulates to; in the other modes the card shows the active target only.
      dependsOnStates: { m: full(S.operationMode) },
      hidden: `_states.m?.val !== '${SLIDER_MODE}'`,
      xs: 12
    };
  }
  numberLine("power", S.currentPower, import_dmTexts.DM_TEXTS["Heating power"], "W", 0);
  if (source === "power") {
    numberLine("heatingLevel", S.heatingLevel, import_dmTexts.DM_TEXTS["Heating level"], "%", 0);
  }
  return {
    id: p.deviceId,
    name: { objectId: `${p.namespace}.${p.objectId}`, property: "common.name" },
    // only the device type; no manufacturer (always Mill) and no MAC address
    model: has(S.deviceType) ? { stateId: full(S.deviceType) } : void 0,
    icon,
    status,
    indicators,
    actions,
    customInfo: Object.keys(items).length ? (
      // The admin understands dependsOnStates and pattern texts, the dm-utils types do not know them.
      { id: p.deviceId, schema: { type: "panel", items } }
    ) : void 0
  };
}
class MillDeviceManagement extends import_dm_utils.DeviceManagement {
  /**
   * @param adapter - Adapter instance
   * @param getDevices - Returns the configured devices of the running adapter
   */
  constructor(adapter, getDevices) {
    super(adapter);
    this.getDevices = getDevices;
  }
  getInstanceInfo() {
    return { apiVersion: "v3" };
  }
  async loadDevices(context) {
    var _a;
    const devices = this.getDevices();
    context.setTotalDevices(devices.length);
    const ns = this.adapter.namespace;
    for (const device of devices) {
      const objectId = device.id;
      const objects = {};
      let deviceType;
      let modelName;
      let controlSignal;
      if (objectId) {
        const prefix = `${ns}.${objectId}.`;
        const own = await this.adapter.getForeignObjectsAsync(`${prefix}*`, "state");
        for (const [id, obj] of Object.entries(own)) {
          objects[id.slice(prefix.length)] = obj;
        }
        const typeState = await this.adapter.getForeignStateAsync(`${prefix}${S.deviceType}`);
        deviceType = typeof (typeState == null ? void 0 : typeState.val) === "string" ? typeState.val : void 0;
        const nameState = await this.adapter.getForeignStateAsync(`${prefix}${S.modelName}`);
        modelName = typeof (nameState == null ? void 0 : nameState.val) === "string" ? nameState.val : void 0;
        const signalState = await this.adapter.getForeignStateAsync(`${prefix}${S.controlSignal}`);
        controlSignal = (_a = signalState == null ? void 0 : signalState.val) != null ? _a : null;
      }
      const exists = Object.keys(objects).length > 0;
      context.addDevice(
        buildCard({
          namespace: ns,
          deviceId: objectId != null ? objectId : `host-${device.configuredHost}`,
          objectId: exists ? objectId : void 0,
          fallbackName: device.userDefinedName,
          deviceType,
          modelName,
          controlSignal,
          objects,
          toggle: (ctx) => this.togglePower(device, ctx)
        })
      );
    }
  }
  /**
   * On/off toggle: reads the current operation mode, asks and writes the new mode (ack=false).
   * The admin loads the actions of a card only when the page opens, so the direction is decided on click.
   *
   * @param device - Device of the card
   * @param context - Action context
   * @returns Answer to the GUI
   */
  async togglePower(device, context) {
    var _a;
    const objectId = device.id;
    if (!objectId) {
      return { refresh: "none" };
    }
    const base = `${this.adapter.namespace}.${objectId}`;
    const modeState = await this.adapter.getForeignStateAsync(`${base}.${S.operationMode}`);
    const target = toggleTarget(modeState == null ? void 0 : modeState.val, device.lastThermostatMode);
    if (!target) {
      return { refresh: "none" };
    }
    const obj = await this.adapter.getForeignObjectAsync(base);
    let name = (obj == null ? void 0 : obj.common.name) || device.userDefinedName;
    if (typeof name === "object" && name !== null) {
      const names = name;
      name = (_a = names.en) != null ? _a : Object.values(names)[0];
    }
    const text = target === MODE_OFF ? question(import_dmTexts.DM_TEXTS["Confirm off"], String(name)) : question(import_dmTexts.DM_TEXTS["Confirm on"], String(name), import_dmTexts.DM_TEXTS[target]);
    if (!await context.showConfirmation(text)) {
      return { refresh: "none" };
    }
    await this.adapter.setForeignStateAsync(`${base}.${S.operationMode}`, target, false);
    return { refresh: "none" };
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_ON_MODE,
  MODE_OFF,
  MODE_OPTIONS,
  MillDeviceManagement,
  POWER_TOGGLE,
  THERMOSTAT_MODES,
  buildCard,
  heatingSource,
  isThermostatMode,
  numberLineHtml,
  question,
  toggleTarget
});
//# sourceMappingURL=deviceManagement.js.map
