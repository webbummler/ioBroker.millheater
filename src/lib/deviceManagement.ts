/**
 * Device manager cards (@iobroker/dm-utils) for the daily operation of the Mill devices.
 *
 * On purpose only what is needed day to day: name, model, reachability, fault report, live values and
 * the controls that exist as states anyway (on/off, operation mode, target temperature). There are no
 * configuration actions (add/search/remove devices, change addresses, settings): that stays in the
 * instance settings and in the object tree.
 *
 * Every control writes its state with ack=false, exactly like a user in the object browser or a script.
 * The command then runs through the normal path of the adapter (onStateChange -> MillHeaterDevice), so the
 * validation and the read-back after the command apply unchanged.
 *
 * The on/off toggle never switches a device from "Off" to permanent heating: switching on restores the
 * last thermostat operation mode the adapter has seen (default "Control individually").
 */

import type { AdapterInstance } from "@iobroker/adapter-core";
import {
	DeviceManagement,
	type ActionContext,
	type DeviceInfo,
	type DeviceLoadContext,
	type DeviceRefreshResponse,
	type JsonFormSchema,
	type StatusIndicator,
} from "@iobroker/dm-utils";
import { DM_TEXTS, type Translated } from "./dmTexts";

/** What the device manager needs to know about a configured device. */
export interface DmDevice {
	/** MAC-based device ID, once the device has been identified. */
	readonly id: string | undefined;
	/** User defined display name. */
	readonly userDefinedName: string;
	/** Configured IP address or hostname, optionally including a TCP port. */
	readonly configuredHost: string;
	/** Last thermostat mode that was reported by or written to the device, kept across restarts. */
	readonly lastThermostatMode: string | undefined;
	/** Whether to show the cumulative energy on this device's card. */
	readonly showEnergyInDeviceManager: boolean;
}

/** Operation mode that switches the heater off. */
export const MODE_OFF = "Off" as const;

/** Operation modes in which the device regulates to a temperature, i.e. "on". */
export const THERMOSTAT_MODES = ["Control individually", "Weekly program", "Independent device"] as const;

/**
 * Checks whether a value is one of the thermostat modes. Pure, for tests.
 *
 * @param mode - Value to check, e.g. read from an object's native part
 * @returns Whether the value is a thermostat mode
 */
export function isThermostatMode(mode: unknown): mode is (typeof THERMOSTAT_MODES)[number] {
	return typeof mode === "string" && (THERMOSTAT_MODES as readonly string[]).includes(mode);
}

/** Mode used for switching on when no previous thermostat mode is known. */
export const DEFAULT_ON_MODE = "Control individually";

/** Only in this mode the target temperature on the card is the "Normal" temperature the slider writes. */
const SLIDER_MODE = "Control individually";

/** Action of the on/off toggle in the status line. */
export const POWER_TOGGLE = "powerToggle";

/** The slider writes once it rests that long. */
const SLIDER_DELAY_MS = 1000;

/** Languages that write a decimal comma. */
const DECIMAL_COMMA = ["de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk"];

/** State IDs relative to the device root that the cards use. */
const S = {
	unreachable: "info.unreachable",
	legacyConnection: "info.connection",
	deviceType: "info.deviceType",
	modelName: "status.name",
	operationKey: "status.operation_key",
	ambientTemperature: "control-status.ambient_temperature",
	controlSignal: "control-status.control_signal",
	currentPower: "control-status.current_power",
	openWindow: "control-status.open_window_active_now",
	operationMode: "control-status.operation_mode",
	setTemperature: "control-status.set_temperature",
	heatingLevel: "settings.heating_level_percentage",
	effectivePower: "consumption.power",
	powerSource: "consumption.power_source",
	powerStatus: "consumption.power_status",
	energy: "consumption.energy",
	energyStatus: "consumption.energy_status",
} as const;

/**
 * Source of the heating indicator on the card.
 *
 * - controlSignal: control signal of the PID controller (panel and storage heaters)
 * - controlSignalOrPower: control signal if the device reports one, otherwise current_power > 0
 *   (Wi-Fi sockets and convection heaters, which run a hysteresis controller)
 * - power: current_power > 0 only (oil heaters: their control signal stays at 100 %, so it says nothing)
 *
 * The Mill documentation describes control_signal as the PID output; according to the controller-type
 * section only panel and storage heaters run a PID controller.
 */
export type HeatingSource = "controlSignal" | "controlSignalOrPower" | "power";

/** Keywords in the model name (status.name) per heating source; the first match wins. */
const MODEL_KEYWORDS: ReadonlyArray<[string, HeatingSource]> = [
	["socket", "controlSignalOrPower"],
	["oil", "power"],
	["panel", "controlSignal"],
	["storage", "controlSignal"],
	["convect", "controlSignalOrPower"],
];

/** Heating source per device type as detected by the adapter (info.deviceType). */
const DEVICE_TYPE_SOURCES: Partial<Record<string, HeatingSource>> = {
	Oil: "power",
	Panel: "controlSignal",
	Storage: "controlSignal",
	"Wi-Fi Socket": "controlSignalOrPower",
	Convection: "controlSignalOrPower",
};

/**
 * Source of the heating indicator. Pure, for tests.
 *
 * The model name decides first, e.g. "Mill HeaterGen3Socket" or "Mill HeaterGen3Panel"; otherwise the device
 * type of the adapter. Unknown devices keep the control signal.
 *
 * @param modelName - Model name reported by the device (status.name)
 * @param deviceType - Device type as reported in info.deviceType
 * @returns Source of the heating indicator
 */
export function heatingSource(modelName: string | undefined, deviceType: string | undefined): HeatingSource {
	const name = modelName?.toLowerCase() ?? "";
	const match = MODEL_KEYWORDS.find(([keyword]) => name.includes(keyword));
	if (match) {
		return match[1];
	}
	return (deviceType && DEVICE_TYPE_SOURCES[deviceType]) || "controlSignal";
}

/**
 * @param body - SVG elements
 * @param color - Fill colour
 * @returns data URL of a 24x24 icon
 */
const svgIcon = (body: string, color: string): string =>
	`data:image/svg+xml;base64,${Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${color}">${body}</svg>`,
	).toString("base64")}`;

// Material Design Icons "power" (Apache 2.0)
const POWER =
	'<path d="M16.56,5.44L15.11,6.89C16.84,7.94 18,9.83 18,12A6,6 0 0,1 12,18A6,6 0 0,1 6,12C6,9.83 7.16,7.94 ' +
	"8.88,6.88L7.44,5.44C5.36,6.88 4,9.28 4,12A8,8 0 0,0 12,20A8,8 0 0,0 20,12C20,9.28 18.64,6.88 " +
	'16.56,5.44M13,3H11V13H13"/>';
// Material Design Icons "fire" (Apache 2.0)
const FIRE =
	'<path d="M17.66 11.2C17.43 10.9 17.15 10.64 16.89 10.38C16.22 9.78 15.46 9.35 14.82 8.72C13.33 7.26 13 4.85 ' +
	"13.95 3C13 3.23 12.17 3.75 11.46 4.32C8.87 6.4 7.85 10.07 9.07 13.22C9.11 13.32 9.15 13.42 9.15 13.55C9.15 " +
	"13.77 9 13.97 8.8 14.05C8.57 14.15 8.33 14.09 8.14 13.93C8.08 13.88 8.04 13.83 8 13.76C6.87 12.33 6.69 10.28 " +
	"7.45 8.64C5.78 10 4.87 12.3 5 14.47C5.06 14.97 5.12 15.47 5.29 15.97C5.43 16.57 5.7 17.17 6 17.7C7.08 19.43 " +
	"8.95 20.67 10.96 20.92C13.1 21.19 15.39 20.8 17.03 19.32C18.86 17.66 19.5 15 18.56 12.72L18.43 12.46C18.22 " +
	'12 17.66 11.2 17.66 11.2Z"/>';
const WINDOW = '<path fill-rule="evenodd" d="M4 3h16v18H4zm2 2v6h5V5zm7 0v6h5V5zm-7 8v6h5v-6zm7 0v6h5v-6z"/>';

/** Warm orange and grey: readable on light and dark cards. */
const ORANGE = "#f57c00";
const GREY = "#8a8a8a";
const ICON_ON = svgIcon(POWER, ORANGE);
const ICON_OFF = svgIcon(POWER, GREY);
const ICON_FIRE = svgIcon(FIRE, ORANGE);
const ICON_FIRE_OFF = svgIcon(FIRE, GREY);
const ICON_WINDOW = svgIcon(WINDOW, ORANGE);
const ICON_WINDOW_OFF = svgIcon(WINDOW, GREY);

/** Options of the operation mode select: the values the state accepts, with translated labels. */
export const MODE_OPTIONS = ([...THERMOSTAT_MODES, MODE_OFF] as const).map(value => ({
	value,
	label: DM_TEXTS[value],
}));

/**
 * @param s - Text
 * @returns Text safe inside HTML
 */
const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * One line "label ... value unit" as HTML pattern per language, for a JSON-config staticText.
 * `_states.v` is the state from dependsOnStates. No curly braces inside the expression: the pattern
 * evaluation of the admin stops at them.
 *
 * The admin draws a read-only number with unit "%" or with `max` as a progress bar with the value set
 * apart below it; this keeps label and value in one line instead.
 *
 * @param label - Label per language
 * @param unit - Unit
 * @param digits - Decimal places
 * @returns HTML per language
 */
export function numberLineHtml(label: Translated, unit: string, digits: number): Translated {
	const html = (lang: string, text: string): string => {
		const value = `Number(_states.v?.val).toFixed(${digits})${DECIMAL_COMMA.includes(lang) ? ".replace('.', ',')" : ""}`;
		return (
			'<div style="display:flex;align-items:center;justify-content:space-between;width:100%;gap:8px;font-size:1rem">' +
			`<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(text)}</div>` +
			'<div style="display:flex;align-items:baseline;gap:4px;white-space:nowrap">' +
			`<span>\${${value}}</span>` +
			`<span style="opacity:0.7;font-size:smaller">${escapeHtml(unit)}</span></div></div>`
		);
	};
	return Object.fromEntries(Object.entries(label).map(([lang, text]) => [lang, html(lang, text)])) as Translated;
}

/**
 * Operation mode the on/off toggle writes. Pure, for tests.
 *
 * On -> "Off". Off -> the last thermostat mode (default "Control individually"); never permanent heating.
 *
 * @param mode - Current operation mode, undefined if not known yet
 * @param lastThermostatMode - Last thermostat mode seen
 * @returns Mode to write, or undefined if the current mode is unknown
 */
export function toggleTarget(mode: unknown, lastThermostatMode: string | undefined): string | undefined {
	if (typeof mode !== "string" || mode === "") {
		return undefined;
	}
	if (mode !== MODE_OFF) {
		return MODE_OFF;
	}
	return isThermostatMode(lastThermostatMode) ? lastThermostatMode : DEFAULT_ON_MODE;
}

/**
 * @param texts - Text per language with {name} and {mode}
 * @param name - Device name
 * @param mode - Mode label per language
 * @returns Texts with the values filled in
 */
export const question = (texts: Translated, name: string, mode?: Translated): Translated =>
	Object.fromEntries(
		Object.entries(texts).map(([lang, text]) => [
			lang,
			text.replace("{name}", name).replace("{mode}", mode ? (mode[lang] ?? mode.en) : ""),
		]),
	) as Translated;

/** Parameters of {@link buildCard}. */
export interface CardParameters {
	/** Adapter namespace, e.g. millheater.0 */
	namespace: string;
	/** Device ID in the GUI (MAC, or host-<address> before the first identification) */
	deviceId: string;
	/** Device object below the namespace (MAC), if it exists */
	objectId?: string;
	/** Name if there is no device object */
	fallbackName: string;
	/** Device type as reported in info.deviceType */
	deviceType?: string;
	/** Model name as reported in status.name */
	modelName?: string;
	/** Current value of control-status.control_signal, if known */
	controlSignal?: ioBroker.StateValue;
	/** Whether the total energy line is enabled for this device. */
	showEnergyInDeviceManager?: boolean;
	/** Existing states of the device: relative ID -> object */
	objects: Record<string, ioBroker.Object | undefined>;
	/** Handler of the on/off toggle */
	toggle?: (context: ActionContext) => Promise<DeviceRefreshResponse<string>>;
}

/**
 * Card of one Mill device. Without objects (never identified) only name and "disconnected". Pure, for tests.
 *
 * @param p - Parameters
 * @returns Device information for the device manager
 */
export function buildCard(p: CardParameters): DeviceInfo<string> {
	const icon = p.deviceType === "Wi-Fi Socket" ? "socket" : "thermostat";
	if (!p.objectId) {
		return { id: p.deviceId, name: p.fallbackName, icon, status: "disconnected" };
	}
	const full = (rel: string): string => `${p.namespace}.${p.objectId}.${rel}`;
	const has = (rel: string): boolean => !!p.objects[rel];
	const writable = (rel: string): boolean => {
		const common = p.objects[rel]?.common as ioBroker.StateCommon | undefined;
		return common?.write === true;
	};

	const status: NonNullable<DeviceInfo<string>["status"]> = {};
	if (has(S.unreachable)) {
		status.connection = { stateId: full(S.unreachable), mapping: { true: "disconnected", false: "connected" } };
	} else if (has(S.legacyConnection)) {
		// Historical trees may not have info.unreachable until the device is identified again.
		status.connection = {
			stateId: full(S.legacyConnection),
			mapping: { true: "connected", false: "disconnected" },
		};
	}
	if (has(S.operationKey)) {
		// empty while there is no fault, otherwise the fault text of the device
		status.warning = { stateId: full(S.operationKey) };
	}

	const indicators: StatusIndicator[] = [];
	const actions: NonNullable<DeviceInfo<string>["actions"]> = [];
	if (has(S.operationMode)) {
		const canSwitch = writable(S.operationMode);
		const off = { icon: ICON_OFF, text: DM_TEXTS.Off, tooltip: canSwitch ? DM_TEXTS["Switch on"] : DM_TEXTS.Off };
		const on = { icon: ICON_ON, text: DM_TEXTS.On, tooltip: canSwitch ? DM_TEXTS["Switch off"] : DM_TEXTS.On };
		const toggle: StatusIndicator = {
			id: "power",
			value: { stateId: full(S.operationMode) },
			// "Off" stays visible: then the toggle shows "Off"
			hideIfEmpty: false,
			levels: [{ value: MODE_OFF, ...off }, on],
			...off,
			order: 10,
		};
		if (canSwitch) {
			toggle.actionId = POWER_TOGGLE;
			const toggleHandler = p.toggle;
			actions.push({
				id: POWER_TOGGLE,
				icon: ICON_OFF,
				description: DM_TEXTS["Switch on"],
				handler: toggleHandler
					? (_deviceId: string, context: ActionContext) => toggleHandler(context)
					: () => ({ refresh: "none" }),
			});
		}
		indicators.push(toggle);
	}
	const source = heatingSource(p.modelName, p.deviceType);
	// Without a numeric control signal a socket or convection heater falls back to current_power.
	const controlSignalMissing =
		!has(S.controlSignal) ||
		(p.controlSignal !== undefined && !(typeof p.controlSignal === "number" && isFinite(p.controlSignal)));
	const useControlSignal =
		has(S.controlSignal) &&
		(source === "controlSignal" || (source === "controlSignalOrPower" && !controlSignalMissing));
	if (useControlSignal) {
		// The relay state is not reported reliably (switched_on is false for a Wi-Fi socket in thermostat mode),
		// so "heating" is derived from the control signal of the controller.
		indicators.push({
			id: "heating",
			value: { stateId: full(S.controlSignal) },
			icon: ICON_FIRE,
			showValue: true,
			unit: "%",
			hideIfEmpty: false,
			// The icons carry their colour (data URLs), so every level brings its own icon.
			levels: [
				{ max: 0, icon: ICON_FIRE_OFF, color: "inactive", tooltip: DM_TEXTS["Not heating"] },
				{ icon: ICON_FIRE, color: ORANGE, tooltip: DM_TEXTS.Heating },
			],
			tooltip: DM_TEXTS.Heating,
			label: DM_TEXTS.Heating,
			order: 20,
		});
	} else if (source !== "controlSignal" && has(S.currentPower)) {
		// current_power is 0 or the rated power of the device, never a measured value: on/off only.
		indicators.push({
			id: "heating",
			value: { stateId: full(S.currentPower) },
			icon: ICON_FIRE,
			hideIfEmpty: false,
			levels: [
				{ max: 0, icon: ICON_FIRE_OFF, color: "inactive", tooltip: DM_TEXTS["Not heating"] },
				{ icon: ICON_FIRE, color: ORANGE, tooltip: DM_TEXTS.Heating },
			],
			tooltip: DM_TEXTS.Heating,
			label: DM_TEXTS.Heating,
			order: 20,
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
					text: DM_TEXTS["Open window"],
					tooltip: DM_TEXTS["Open window detected"],
				},
				{
					value: "Enabled not active now",
					icon: ICON_WINDOW_OFF,
					color: "inactive",
					tooltip: DM_TEXTS["Open window detection active"],
				},
				{ icon: ICON_WINDOW_OFF, color: "inactive", tooltip: DM_TEXTS["Open window detection off"] },
			],
			tooltip: DM_TEXTS["Open window"],
			label: DM_TEXTS["Open window"],
			configurable: true,
			order: 30,
		});
	}

	// The values of the running operation, directly on the card
	const items: Record<string, Record<string, unknown>> = {};
	const numberLine = (key: string, rel: string, label: Translated, unit: string, digits: number): void => {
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
			xs: 12,
		};
	};
	numberLine("temperature", S.ambientTemperature, DM_TEXTS["Room temperature"], "°C", 1);
	if (has(S.operationMode)) {
		items.operationMode = {
			type: "state",
			oid: full(S.operationMode),
			foreign: true,
			label: DM_TEXTS["Operation mode"],
			control: "select",
			options: MODE_OPTIONS,
			readOnly: !writable(S.operationMode),
			xs: 12,
		};
	}
	numberLine("targetTemperature", S.setTemperature, DM_TEXTS["Target temperature"], "°C", 1);
	if (has(S.setTemperature)) {
		// In "Off" the device reports 0 as set temperature: no target then.
		items.targetTemperature.hidden =
			"!(typeof _states.v?.val === 'number' && isFinite(_states.v.val) && _states.v.val >= 5)";
	}
	if (writable(S.setTemperature) && has(S.operationMode)) {
		const common = p.objects[S.setTemperature]?.common as ioBroker.StateCommon | undefined;
		items.targetSlider = {
			type: "state",
			oid: full(S.setTemperature),
			foreign: true,
			label: "",
			control: "slider",
			min: common?.min ?? 5,
			max: common?.max ?? 35,
			step: 0.5,
			unit: "°C",
			digits: 1,
			controlDelay: SLIDER_DELAY_MS,
			// The slider writes the "Normal" temperature. Only in "Control individually" this is the
			// temperature the device regulates to; in the other modes the card shows the active target only.
			dependsOnStates: { m: full(S.operationMode) },
			hidden: `_states.m?.val !== '${SLIDER_MODE}'`,
			xs: 12,
		};
	}
	// The card always displays the effective power selected in consumption.power.
	numberLine("power", S.effectivePower, DM_TEXTS["Heating power"], "W", 0);
	if (items.power && has(S.powerSource)) {
		items.power.dependsOnStates = { v: full(S.effectivePower), p: full(S.powerSource) };
		items.power.hidden =
			"_states.p?.val === 'none' || !(typeof _states.v?.val === 'number' && isFinite(_states.v.val))";
	}
	if (has(S.powerStatus)) {
		items.powerProblem = {
			type: "staticText",
			text: DM_TEXTS["Power measurement not available"],
			dependsOnStates: { s: full(S.powerStatus), p: full(S.powerSource) },
			hidden: "!_states.s?.val || _states.s.val === 'ok' || _states.s.val === 'waiting' || _states.p?.val === 'none'",
			xs: 12,
		};
	}
	if (p.showEnergyInDeviceManager) {
		numberLine("energy", S.energy, DM_TEXTS["Energy consumed"], "kWh", 2);
		if (has(S.energyStatus)) {
			items.energyProblem = {
				type: "staticText",
				text: DM_TEXTS["Energy measurement not available"],
				dependsOnStates: { s: full(S.energyStatus) },
				hidden: "!_states.s?.val || _states.s.val === 'ok' || _states.s.val === 'waiting' || _states.s.val === 'inactive'",
				xs: 12,
			};
		}
	}
	if (source === "power") {
		// Oil heaters: the set heating level (40/60/100 % of the rated power), a setting, not a live value
		numberLine("heatingLevel", S.heatingLevel, DM_TEXTS["Heating level"], "%", 0);
	}

	return {
		id: p.deviceId,
		name: { objectId: `${p.namespace}.${p.objectId}`, property: "common.name" },
		// only the device type; no manufacturer (always Mill) and no MAC address
		model: has(S.deviceType) ? { stateId: full(S.deviceType) } : undefined,
		icon,
		status,
		indicators,
		actions,
		customInfo: Object.keys(items).length
			? // The admin understands dependsOnStates and pattern texts, the dm-utils types do not know them.
				{ id: p.deviceId, schema: { type: "panel", items } as unknown as JsonFormSchema }
			: undefined,
	};
}

/** Device manager of the adapter. */
export class MillDeviceManagement extends DeviceManagement {
	/**
	 * @param adapter - Adapter instance
	 * @param getDevices - Returns the configured devices of the running adapter
	 */
	public constructor(
		adapter: AdapterInstance,
		private readonly getDevices: () => readonly DmDevice[],
	) {
		super(adapter);
	}

	protected override getInstanceInfo(): { apiVersion: "v3" } {
		// no instance actions: adding or removing devices is configuration
		return { apiVersion: "v3" };
	}

	protected override async loadDevices(context: DeviceLoadContext<string>): Promise<void> {
		const devices = this.getDevices();
		context.setTotalDevices(devices.length);
		const ns = this.adapter.namespace;
		for (const device of devices) {
			const objectId = device.id;
			const objects: Record<string, ioBroker.Object> = {};
			let deviceType: string | undefined;
			let modelName: string | undefined;
			let controlSignal: ioBroker.StateValue | undefined;
			if (objectId) {
				const prefix = `${ns}.${objectId}.`;
				const own = await this.adapter.getForeignObjectsAsync(`${prefix}*`, "state");
				for (const [id, obj] of Object.entries(own)) {
					objects[id.slice(prefix.length)] = obj;
				}
				const typeState = await this.adapter.getForeignStateAsync(`${prefix}${S.deviceType}`);
				deviceType = typeof typeState?.val === "string" ? typeState.val : undefined;
				const nameState = await this.adapter.getForeignStateAsync(`${prefix}${S.modelName}`);
				modelName = typeof nameState?.val === "string" ? nameState.val : undefined;
				const signalState = await this.adapter.getForeignStateAsync(`${prefix}${S.controlSignal}`);
				controlSignal = signalState?.val ?? null;
			}
			const exists = Object.keys(objects).length > 0;
			context.addDevice(
				buildCard({
					namespace: ns,
					deviceId: objectId ?? `host-${device.configuredHost}`,
					objectId: exists ? objectId : undefined,
					fallbackName: device.userDefinedName,
					deviceType,
					modelName,
					controlSignal,
					showEnergyInDeviceManager: device.showEnergyInDeviceManager,
					objects,
					toggle: ctx => this.togglePower(device, ctx),
				}),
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
	public async togglePower(device: DmDevice, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
		const objectId = device.id;
		if (!objectId) {
			return { refresh: "none" };
		}
		const base = `${this.adapter.namespace}.${objectId}`;
		const modeState = await this.adapter.getForeignStateAsync(`${base}.${S.operationMode}`);
		const target = toggleTarget(modeState?.val, device.lastThermostatMode);
		if (!target) {
			return { refresh: "none" };
		}
		const obj = await this.adapter.getForeignObjectAsync(base);
		let name: unknown = obj?.common.name || device.userDefinedName;
		if (typeof name === "object" && name !== null) {
			const names = name as Partial<Record<string, string>>;
			name = names.en ?? Object.values(names)[0];
		}
		const text =
			target === MODE_OFF
				? question(DM_TEXTS["Confirm off"], String(name))
				: question(DM_TEXTS["Confirm on"], String(name), DM_TEXTS[target as (typeof THERMOSTAT_MODES)[number]]);
		if (!(await context.showConfirmation(text))) {
			return { refresh: "none" };
		}
		this.adapter.setForeignState(`${base}.${S.operationMode}`, target, false);
		// the indicator follows the operation mode by itself, the card needs no reload
		return { refresh: "none" };
	}
}
