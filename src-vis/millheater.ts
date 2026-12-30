/**
 * Type definitions for the VIS 1 browser runtime.
 * VIS and jQuery are provided by the host; this file is intentionally self-contained.
 */
/** Primitive value types returned by the datapoints used in VIS widgets. */
type StateValue = string | number | boolean | null;

/** Attributes supplied by the VIS widget templates. */
interface WidgetData {
    deviceOid?: string;
    deviceOid1?: string;
    deviceOid2?: string;
    deviceOid3?: string;
    deviceOid4?: string;
    deviceOid5?: string;
    deviceOid6?: string;
    deviceOid7?: string;
    deviceOid8?: string;
    title?: string;
    subtitle?: string;
    detailView?: string;
    theme?: string;
    historyInstance?: string;
    range?: string;
    [key: string]: string | undefined;
}

/** Resolves relative datapoint IDs and current values for one configured device. */
interface Device {
    prefix: string;
    states: Record<string, unknown>;
    has(relativeId: string): boolean;
    val(relativeId: string): StateValue | null;
    oid(relativeId: string): string;
}

/** Raw timer entry read from the weekly-program state. */
interface WeeklyProgramEntry {
    day: string;
    time: string;
    type: string;
}

/** Normalized weekly-program entry with minutes since Monday 00:00. */
interface WeeklyProgramPeriod {
    m: number;
    type: string;
}

/** Temperature presets indexed by their Mill program type. */
interface DeviceTemps {
    [type: string]: StateValue | null;
}

/** Current operating state displayed by the widgets. */
interface WidgetState {
    type: string;
    text: string;
    until: string;
}

/** One rendered interval in a day's weekly-program band. */
interface DayBlock {
    a: number;
    b: number;
    type: string | null;
}

/** Timestamp/value pair returned by the history adapter. */
type HistoryPoint = [number, number];

/** History points grouped by datapoint key for chart rendering. */
interface HistorySeries {
    temp?: HistoryPoint[];
    target?: HistoryPoint[];
    power?: HistoryPoint[];
    hum?: HistoryPoint[];
    [key: string]: HistoryPoint[] | undefined;
}

/** Options passed to the VIS history connection. */
interface HistoryOptions {
    instance: string;
    start?: number;
    end: number;
    ignoreNull: boolean;
    timeout: number;
    count: number;
    aggregate?: "average" | "none";
    step?: number;
    returnNewestEntries?: boolean;
}

/** One raw history record returned by the VIS history connection. */
interface HistoryEntry {
    val?: StateValue;
    ts?: number;
}

/** Subset of the objects read by the history chart: system.config (default instance) and recorded states. */
interface SystemConfigObject {
    common?: {
        defaultHistory?: string;
        custom?: Record<string, { enabled?: boolean } | null | undefined> | null;
    };
}

/** Callback-based connection methods exposed by the VIS runtime. */
interface VisConnection {
    subscribe(ids: string[]): void;
    getStates(
        pattern: string,
        callback: (error: unknown, states: Record<string, unknown> | null | undefined) => void,
    ): void;
    getObject(
        id: string,
        callback: (error: unknown, object: SystemConfigObject | null | undefined) => void,
    ): void;
    getHistory(
        id: string,
        options: HistoryOptions,
        callback: (error: unknown, result: Array<HistoryEntry | null> | null | undefined) => void,
    ): void;
}

/** Minimal VIS 1 API surface used by the Mill heater widgets. */
interface VisApi {
    language?: string;
    subscribing?: {
        active?: string[];
    };
    states: {
        attr(id: string): StateValue | undefined;
        bind(id: string, callback: () => void): void;
    };
    conn: VisConnection;
    binds: Record<string, unknown>;
    updateState(id: string, state: unknown): void;
    setValue(id: string, value: StateValue): void;
    editMode?: boolean;
}

/** Minimal event shape required by the widget click handlers. */
interface JQueryEvent {
    stopPropagation(): void;
}

/** Minimal jQuery collection surface used by the widget implementation. */
interface JQueryLike {
    readonly length: number;
    readonly [index: number]: Element;
    toggleClass(className: string, force?: boolean): JQueryLike;
    addClass(className: string): JQueryLike;
    empty(): JQueryLike;
    append(...items: Array<string | Node | JQueryLike>): JQueryLike;
    find(selector: string): JQueryLike;
    html(): string;
    html(value: string): JQueryLike;
    text(value: unknown): JQueryLike;
    data(key: string, value: unknown): JQueryLike;
    on(eventName: string, callback: (this: Element, event: JQueryEvent) => void): JQueryLike;
    attr(name: string): string | undefined;
    attr(name: string, value: string): JQueryLike;
    prop(name: string, value: boolean): JQueryLike;
    val(): string;
    val(value: string): JQueryLike;
    each(callback: (this: Element) => void): JQueryLike;
    width(): number;
    height(): number;
}

/** Minimal jQuery factory and static methods used by the widget implementation. */
interface JQueryStatic {
    (selector: string | Element | Document): JQueryLike;
    contains(container: Node, contained: Node): boolean;
    extend(deep: boolean, target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown>;
}

/** Additional localization dictionary exposed globally by the widget bundle. */
interface Window {
    millheaterTexts?: Record<string, Partial<Record<string, string>>>;
}

declare const $: JQueryStatic;
declare const vis: VisApi;
declare var systemDictionary: Record<string, unknown> | undefined;

/** Public methods registered as `vis.binds.millheater` for the VIS 1 widgets. */
interface WidgetBindings {
    version: string;
    lang(): string;
    t(key: string, ...args: unknown[]): string;
    num(value: unknown, digits: number): string | null;
    text(value: unknown): string;
    esc(value: unknown): string;
    dark(data: WidgetData): boolean;
    subscribe(states: Record<string, unknown>): void;
    start(
        widgetID: string,
        data: WidgetData,
        prefixes: Array<string | undefined>,
        build: (
            root: JQueryLike,
            devices: Device[],
            data: WidgetData,
        ) => (() => void) | null | undefined,
    ): number | void;
    device(prefix: string, states: Record<string, unknown>): Device;
    temps(device: Device): DeviceTemps;
    program(device: Device): WeeklyProgramPeriod[];
    weekMinute(date?: Date): number;
    typeAt(program: WeeklyProgramPeriod[], minute: number): string | null;
    hhmm(minutes: number): string;
    label(type: string): string;
    typeText(type: string, temps: DeviceTemps): string;
    state(device: Device): WidgetState;
    chip(state: WidgetState, extra?: string): string;
    name(device: Device, data: WidgetData): StateValue | undefined;
    kind(device: Device): string;
    target(device: Device): number | null;
    canSetTarget(device: Device): boolean;
    setTarget(device: Device, delta: number): void;
    powerText(device: Device): string;
    heatingText(device: Device): string;
    isOn(device: Device): boolean;
    rememberMode(device: Device): void;
    toggle(device: Device): void;
    go(view?: string): void;
    page(widgetID: string, view: string, data: WidgetData): number | void;
    card(widgetID: string, view: string, data: WidgetData): void;
    phone(widgetID: string, view: string, data: WidgetData): void;
    thermostat(widgetID: string, view: string, data: WidgetData): void;
    title(widgetID: string, view: string, data: WidgetData): void;
    values(widgetID: string, view: string, data: WidgetData): void;
    mode(widgetID: string, view: string, data: WidgetData): void;
    dayBlocks(program: WeeklyProgramPeriod[], day: number): DayBlock[];
    bandHtml(blocks: DayBlock[], day: number, temps: DeviceTemps, withText: boolean): string;
    devicesOf(data: WidgetData): string[];
    today(widgetID: string, view: string, data: WidgetData): void;
    summary(widgetID: string, view: string, data: WidgetData): void;
    history(widgetID: string, view: string, data: WidgetData): void;
    historyInstance(data: WidgetData, callback: (instance: string) => void): void;
    historyLoad(
        device: Device,
        data: WidgetData,
        range: string,
        done: (series: HistorySeries, notes: string[]) => void,
    ): void;
    historyPoints(key: string, entries: Array<HistoryEntry | null> | null | undefined): HistoryPoint[];
    historyBefore(
        oid: string,
        key: string,
        instance: string,
        start: number,
        pts: HistoryPoint[],
        done: (before: number | null, recorded: boolean) => void,
    ): void;
    niceStep(distance: number): number;
    scale(min: number, max: number): { min: number; max: number; step: number };
    svg(tag: string, attrs: Record<string, string | number>): SVGElement;
    historyDraw(root: JQueryLike, device: Device, series: HistorySeries, range: string): void;
}

/*
 * ioBroker.millheater - widgets for vis 1.x
 *
 * Every widget needs one attribute: the device object (millheater.<n>.<mac>). It finds the data points
 * below it itself and subscribes them. The overview widgets (today, summary) take up to eight devices.
 * Writing: only the target temperature and the operation mode (control-status.set_temperature,
 * control-status.operation_mode) - the same states the device card in the admin writes.
 *
 * On/off: switching off writes the mode "Off"; switching on restores the last thermostat mode this browser has
 * seen for the device (default "Control individually") - never permanent heating.
 * Target: the device reports the active target in control-status.set_temperature (0 while "Off"). The − / +
 * buttons write the "Normal" temperature, which is the active one only in "Control individually"; in the other
 * modes they are disabled.
 *
 * History: the chart reads the recorded values with the vis connection (getHistory) from the instance in the
 * attribute "History instance" (empty = default history instance of the system). Which adapter records is up
 * to the user (history, influxdb, sql); this adapter switches no recording on.
 */
/* global vis, $, systemDictionary */
'use strict';

(function () {
    var TYPES = ['Comfort', 'Sleep', 'Away', 'Normal', 'Off', 'AlwaysHeating'];
    var TEMP_TYPES = ['Comfort', 'Sleep', 'Away', 'Normal'];
    var DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    var MODES = ['Control individually', 'Weekly program', 'Independent device', 'Off'];
    var THERMOSTAT_MODES = ['Control individually', 'Weekly program', 'Independent device'];
    /** Only in this mode the reported target is the Normal temperature the − / + buttons write */
    var TARGET_MODE = 'Control individually';
    var DEFAULT_ON_MODE = 'Control individually';
    /** Data points of the device, relative to the device object */
    var ID = {
        temperature: 'control-status.ambient_temperature',
        target: 'control-status.set_temperature',
        mode: 'control-status.operation_mode',
        signal: 'control-status.control_signal',
        power: 'control-status.current_power',
        openWindow: 'control-status.open_window_active_now',
        unreachable: 'info.unreachable',
        legacyOnline: 'info.connection',
        deviceType: 'info.deviceType',
        customName: 'status.custom_name',
        childLock: 'settings.child_lock',
        humidity: 'control-status.humidity',
        effectivePower: 'consumption.power',
        powerStatus: 'consumption.power_status',
    };
    var KINDS: Record<string, string> = { 'Wi-Fi Socket': 'socket', Panel: 'panel', Storage: 'storage', Oil: 'oil', Convection: 'convection' };
    var SVGNS = 'http://www.w3.org/2000/svg';

    var b: WidgetBindings = {
        version: '0.3.0',

        lang: function () {
            var l = (typeof vis !== 'undefined' && vis.language) || 'en';
            return String(l).toLowerCase();
        },

        /** Text in the vis language; %s is replaced by the arguments in order */
        t: function (key) {
            var e = (window.millheaterTexts || {})[key];
            var text = (e && (e[b.lang()] || e.en)) || key;
            for (var i = 1; i < arguments.length; i++) {
                text = text.replace('%s', String(arguments[i]));
            }
            return text;
        },

        num: function (v, digits) {
            if (v === null || v === undefined || v === '') {
                return null;
            }
            var n = parseFloat(String(v));
            if (isNaN(n)) {
                return null;
            }
            var s = n.toFixed(digits);
            var l = b.lang();
            return l === 'en' || l === 'zh-cn' ? s : s.replace('.', ',');
        },

        /** Attribute text; "@Key" is translated (the ready-made views use it, so they work in every language) */
        text: function (s: unknown): string {
            var value = String(s || '');
            return value.charAt(0) === '@' ? b.t(value.slice(1)) : value;
        },

        esc: function (s) {
            return $('<span>')
                .text(String(s === null || s === undefined ? '' : s))
                .html();
        },

        dark: function (data) {
            if (data.theme === 'dark') {
                return true;
            }
            if (data.theme === 'light') {
                return false;
            }
            return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        },

        /** Subscribes states that vis does not know yet (vis only subscribes the ids of the attributes) */
        subscribe: function (states) {
            var fresh: string[] = [];
            var active = (vis.subscribing && vis.subscribing.active) || null;
            Object.keys(states).forEach(function (id) {
                var s = states[id];
                if (s && vis.states.attr(id + '.val') === undefined) {
                    vis.updateState(id, s);
                }
                if (!active) {
                    fresh.push(id);
                } else if (active.indexOf(id) === -1) {
                    active.push(id);
                    fresh.push(id);
                }
            });
            if (fresh.length) {
                vis.conn.subscribe(fresh);
            }
        },

        /**
         * Common frame of all widgets: waits for the DOM, reads the states of the device(s), builds and binds.
         *
         * @param {string} widgetID Widget id
         * @param {object} data Attributes
         * @param {string[]} prefixes Device objects
         * @param {function} build ($root, devices, data) => redraw function
         */
        start: function (widgetID, data, prefixes, build) {
            var $div = $('#' + widgetID);
            if (!$div.length) {
                return setTimeout(function () {
                    b.start(widgetID, data, prefixes, build);
                }, 100);
            }
            var $root = $('<div class="mlv"></div>').toggleClass('mlv-dark', b.dark(data));
            $div.empty().append($root);
            var devicePrefixes = prefixes.filter(function (p): p is string {
                return !!p;
            });
            if (!devicePrefixes.length) {
                $root.html(
                    '<div class="mlv-note">' + b.t('No device', '<code>millheater.0.&lt;mac&gt;</code>') + '</div>',
                );
                return;
            }
            var devices: Device[] = [];
            var open = devicePrefixes.length;
            devicePrefixes.forEach(function (prefix, i) {
                vis.conn.getStates(prefix + '.*', function (err, states) {
                    states = states || {};
                    b.subscribe(states);
                    devices[i] = b.device(prefix, states);
                    if (--open) {
                        return;
                    }
                    var redraw = build($root, devices, data);
                    if (typeof redraw !== 'function') {
                        return;
                    }
                    var redrawHandler = redraw as () => void;
                    var bound: string[] = [];
                    devices.forEach(function (d) {
                        Object.keys(d.states).forEach(function (id) {
                            vis.states.bind(id + '.val', redrawHandler);
                            bound.push(id + '.val');
                        });
                    });
                    $div.data('bound', bound);
                    $div.data('bindHandler', redraw);
                    redraw();
                });
            });
        },

        /** Access to the values of one device */
        device: function (prefix, states) {
            return {
                prefix: prefix,
                states: states,
                has: function (rel) {
                    return Object.prototype.hasOwnProperty.call(states, prefix + '.' + rel);
                },
                val: function (rel) {
                    var v = vis.states.attr(prefix + '.' + rel + '.val');
                    return v === undefined ? null : v;
                },
                oid: function (rel) {
                    return prefix + '.' + rel;
                },
            };
        },

        temps: function (d) {
            return {
                Comfort: d.val('settings.temperature.comfort'),
                Sleep: d.val('settings.temperature.sleep'),
                Away: d.val('settings.temperature.away'),
                Normal: b.target(d),
            };
        },

        /** Weekly program as [{m (minutes since Monday 00:00), type}] */
        program: function (d) {
            var list: WeeklyProgramEntry[] = [];
            try {
                // The weekly-program channel contains the timers state; the band falls back to the mode of the day when it is unavailable.
                list = d.has('settings.weekly_program.timers')
                    ? JSON.parse(String(d.val('settings.weekly_program.timers') || '[]'))
                    : [];
            } catch (e) {
                list = [];
            }
            return (Array.isArray(list) ? list : [])
                .map(function (e) {
                    var p = String(e.time || '').split(':');
                    return { m: DAYS.indexOf(e.day) * 1440 + Number(p[0]) * 60 + Number(p[1]), type: e.type };
                })
                .filter(function (e) {
                    return e.m >= 0 && !isNaN(e.m);
                })
                .sort(function (x, y) {
                    return x.m - y.m;
                });
        },

        weekMinute: function (date) {
            date = date || new Date();
            return ((date.getDay() + 6) % 7) * 1440 + date.getHours() * 60 + date.getMinutes();
        },

        /** Type at a minute of the week; null without program */
        typeAt: function (prog, m) {
            if (!prog.length) {
                return null;
            }
            var t = prog[prog.length - 1].type;
            prog.forEach(function (p) {
                if (p.m <= m) {
                    t = p.type;
                }
            });
            return t;
        },

        hhmm: function (m) {
            m = ((m % 1440) + 1440) % 1440;
            return ('0' + Math.floor(m / 60)).slice(-2) + ':' + ('0' + (m % 60)).slice(-2);
        },

        label: function (type) {
            return b.t(type);
        },

        typeText: function (type, temps) {
            var v = temps[type];
            var formatted = b.num(v, 1);
            return TEMP_TYPES.indexOf(type) >= 0 && formatted !== null
                ? b.label(type) + ' (' + formatted.replace(/[.,]0$/, '') + ' °C)'
                : b.label(type);
        },

        /**
         * What the device does now: {type, text, until}. Weekly program: the running period and when it ends;
         * other modes: the mode itself (Normal colour while regulating, grey while off).
         */
        state: function (d) {
            var mode = String(d.val('control-status.operation_mode') || '');
            var temps = b.temps(d);
            if (mode === 'Weekly program' && b.program(d).length) {
                var prog = b.program(d);
                var now = b.weekMinute();
                var type = b.typeAt(prog, now) || 'Normal';
                var next: number | null = null;
                prog.forEach(function (p) {
                    if (next === null && p.m > now) {
                        next = p.m;
                    }
                });
                if (next === null && prog.length) {
                    next = prog[0].m + 7 * 1440;
                }
                return { type: type, text: b.typeText(type, temps), until: next === null ? '' : b.hhmm(next) };
            }
            if (mode === 'Off') {
                return { type: 'Off', text: b.t('Off'), until: '' };
            }
            if (MODES.indexOf(mode) >= 0) {
                return {
                    type: 'Normal',
                    text: b.t(mode) + ' (' + (b.num(b.target(d), 1) || '–').replace(/[.,]0$/, '') + ' °C)',
                    until: '',
                };
            }
            return { type: 'Off', text: mode || '–', until: '' };
        },

        chip: function (st, extra) {
            return (
                '<span class="mlv-chip mlv-c-' +
                st.type +
                '">' +
                b.esc(st.text) +
                (extra ? ' ' + b.esc(extra) : '') +
                '</span>'
            );
        },

        name: function (d, data) {
            return b.text(data.title) || d.val(ID.customName) || d.prefix.split('.').pop();
        },

        kind: function (d) {
            return b.t('kind.' + (KINDS[String(d.val(ID.deviceType))] || 'unknown'));
        },

        /** Active target in °C, null while off (the device reports 0 then) */
        target: function (d) {
            var v = parseFloat(String(d.val(ID.target)));
            return isNaN(v) || v < 5 ? null : v;
        },

        /** Whether − / + may write the target: only in "Control individually" it is the active one */
        canSetTarget: function (d) {
            return String(d.val(ID.mode) || '') === TARGET_MODE && b.target(d) !== null;
        },

        setTarget: function (d, delta) {
            if (!b.canSetTarget(d)) {
                return;
            }
            var target = b.target(d);
            if (target === null) {
                return;
            }
            var v = Math.min(35, Math.max(5, Math.round((target + delta) * 2) / 2));
            vis.setValue(d.oid(ID.target), v);
        },

        /** Power with unit; bad or missing measurements are shown as unavailable, never as zero. */
        powerText: function (d) {
            var value = d.val(ID.effectivePower);
            if (d.val(ID.powerStatus) !== 'ok' || typeof value !== 'number' || !isFinite(value)) {
                return '– W';
            }
            return b.num(value, 0) + ' W';
        },

        /** Heating source per device type, matching the Device Manager. */
        heatingText: function (d) {
            var kind = String(d.val(ID.deviceType) || '');
            var signalValue = d.val(ID.signal);
            var signal = Number(signalValue);
            var hasSignal = d.has(ID.signal) && signalValue !== null && signalValue !== undefined && isFinite(signal);

            // Oil heaters report the requested power, not actual heating, as control_signal.
            // Wi-Fi sockets and convection heaters can fall back to current_power if no control signal is available.
            var usePower = kind === 'Oil' || ((kind === 'Wi-Fi Socket' || kind === 'Convection') && !hasSignal);
            if (usePower) {
                var powerValue = d.val(ID.power);
                var power = Number(powerValue);
                if (!d.has(ID.power) || powerValue === null || powerValue === undefined || !isFinite(power)) {
                    return '–';
                }
                return power > 0 ? b.t('yes') : b.t('no');
            }

            if (!hasSignal) {
                return '–';
            }
            return signal > 0 ? b.t('yes') + ' (' + b.num(signal, 0) + ' %)' : b.t('no');
        },

        isOn: function (d) {
            var mode = String(d.val(ID.mode) || '');
            return mode !== '' && mode !== 'Off';
        },

        /** Remembers the last thermostat mode per device in the browser, for switching on again */
        rememberMode: function (d) {
            var mode = String(d.val(ID.mode) || '');
            if (THERMOSTAT_MODES.indexOf(mode) >= 0) {
                try {
                    window.localStorage.setItem('millheater.lastMode.' + d.prefix, mode);
                } catch (e) {
                    // storage not available: switching on falls back to the default mode
                }
            }
        },

        /** On/off: off writes "Off", on the last thermostat mode (never permanent heating) */
        toggle: function (d) {
            var mode = String(d.val(ID.mode) || '');
            if (!mode) {
                return;
            }
            if (b.isOn(d)) {
                vis.setValue(d.oid(ID.mode), 'Off');
                return;
            }
            var last: string | null = null;
            try {
                last = window.localStorage.getItem('millheater.lastMode.' + d.prefix);
            } catch (e) {
                last = null;
            }
            vis.setValue(
                d.oid(ID.mode),
                last !== null && THERMOSTAT_MODES.indexOf(last) >= 0 ? last : DEFAULT_ON_MODE,
            );
        },

        go: function (view) {
            if (view && !vis.editMode) {
                window.location.hash = '#' + view;
            }
        },

        /* ------------------------------------------------------------------ widgets */

        /** Background of a view with title (follows the colour scheme) */
        page: function (widgetID, view, data) {
            var $div = $('#' + widgetID);
            if (!$div.length) {
                return setTimeout(function () {
                    b.page(widgetID, view, data);
                }, 100);
            }
            var $root = $('<div class="mlv mlv-page"></div>').toggleClass('mlv-dark', b.dark(data));
            $root.html(
                (data.subtitle ? '<div class="mlv-over">' + b.esc(b.text(data.subtitle)) + '</div>' : '') +
                    (data.title ? '<h1>' + b.esc(b.text(data.title)) + '</h1>' : '') +
                    (data.detailView
                        ? '<a class="mlv-back" href="#' + b.esc(data.detailView) + '">← ' + b.esc(b.t('Back')) + '</a>'
                        : ''),
            );
            $div.empty().append($root);
        },

        /** Device card of the overview */
        card: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs, data) {
                var d = devs[0];
                $root.addClass('mlv-card mlv-box');
                $root.html(
                    '<div class="mlv-head"><div><div class="mlv-name"></div><div class="mlv-sub"></div></div><span class="mlv-dot"></span></div>' +
                        '<div class="mlv-big"><span class="mlv-temp"></span><span class="mlv-unit">°C</span></div>' +
                        '<div class="mlv-row"><span class="mlv-state"></span><span class="mlv-target mlv-muted"></span></div>' +
                        '<div class="mlv-foot"><span class="mlv-power"></span><span class="mlv-heating"></span></div>' +
                        '<div class="mlv-buttons"><button class="mlv-btn mlv-minus">−</button><button class="mlv-btn mlv-plus">+</button><button class="mlv-btn mlv-wide mlv-onoff"></button></div>',
                );
                $root
                    .find('.mlv-minus')
                    .attr('aria-label', b.t('Lower target'))
                    .on('click', function (e) {
                        e.stopPropagation();
                        b.setTarget(d, -0.5);
                    });
                $root
                    .find('.mlv-plus')
                    .attr('aria-label', b.t('Raise target'))
                    .on('click', function (e) {
                        e.stopPropagation();
                        b.setTarget(d, 0.5);
                    });
                $root.find('.mlv-onoff').on('click', function (e) {
                    e.stopPropagation();
                    b.toggle(d);
                });
                if (data.detailView) {
                    $root.addClass('mlv-link').on('click', function () {
                        b.go(data.detailView);
                    });
                }
                return function () {
                    var online = d.has(ID.unreachable) ? d.val(ID.unreachable) !== true : d.val(ID.legacyOnline) !== false;
                    var st = b.state(d);
                    b.rememberMode(d);
                    $root.find('.mlv-name').text(b.name(d, data));
                    $root.find('.mlv-sub').text(b.kind(d));
                    $root
                        .find('.mlv-dot')
                        .toggleClass('mlv-off', !online)
                        .attr('title', b.t(online ? 'reachable' : 'unreachable'));
                    $root.find('.mlv-temp').text(b.num(d.val('control-status.ambient_temperature'), 1) || '–');
                    $root.find('.mlv-state').html(b.chip(st));
                    $root
                        .find('.mlv-target')
                        .text(b.t('Target') + ' ' + (b.num(b.target(d), 1) || '–') + ' °C');
                    $root.find('.mlv-power').text(b.powerText(d));
                    $root.find('.mlv-heating').text(b.heatingText(d));
                    $root.find('.mlv-minus, .mlv-plus').prop('disabled', !b.canSetTarget(d));
                    $root.find('.mlv-onoff').text(b.isOn(d) ? b.t('Switch off') : b.t('Switch on'));
                };
            });
        },

        /** Phone card: compact, one per device */
        phone: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs, data) {
                var d = devs[0];
                $root.addClass('mlv-phone mlv-box');
                $root.html(
                    '<div class="mlv-left"><div class="mlv-name"></div><span class="mlv-state"></span><span class="mlv-power mlv-muted"></span></div>' +
                        '<div class="mlv-right"><div class="mlv-big"><span class="mlv-temp"></span><span class="mlv-unit">°C</span></div>' +
                        '<div class="mlv-set"><button class="mlv-btn mlv-round mlv-minus">−</button><span class="mlv-target"></span><button class="mlv-btn mlv-round mlv-plus">+</button></div></div>',
                );
                $root
                    .find('.mlv-minus')
                    .attr('aria-label', b.t('Lower target'))
                    .on('click', function () {
                        b.setTarget(d, -0.5);
                    });
                $root
                    .find('.mlv-plus')
                    .attr('aria-label', b.t('Raise target'))
                    .on('click', function () {
                        b.setTarget(d, 0.5);
                    });
                return function () {
                    $root.find('.mlv-name').text(b.name(d, data));
                    $root.find('.mlv-state').html(b.chip(b.state(d)));
                    $root
                        .find('.mlv-power')
                        .text(b.t('Current power') + ' ' + b.powerText(d));
                    $root.find('.mlv-temp').text(b.num(d.val('control-status.ambient_temperature'), 1) || '–');
                    $root.find('.mlv-target').text((b.num(b.target(d), 1) || '–') + ' °C');
                    $root.find('.mlv-minus, .mlv-plus').prop('disabled', !b.canSetTarget(d));
                    b.rememberMode(d);
                };
            });
        },

        /** Detail: room temperature, running period, target with − / + */
        thermostat: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs) {
                var d = devs[0];
                $root.addClass('mlv-thermo mlv-box');
                $root.html(
                    '<span class="mlv-muted">' +
                        b.esc(b.t('Room temperature')) +
                        '</span>' +
                        '<div class="mlv-huge"><span class="mlv-temp"></span><span class="mlv-unit">°C</span></div>' +
                        '<span class="mlv-state"></span>' +
                        '<div class="mlv-set"><button class="mlv-btn mlv-round mlv-minus">−</button>' +
                        '<div class="mlv-col"><span class="mlv-muted">' +
                        b.esc(b.t('Target')) +
                        '</span><span class="mlv-target"></span></div>' +
                        '<button class="mlv-btn mlv-round mlv-plus">+</button></div>',
                );
                $root
                    .find('.mlv-minus')
                    .attr('aria-label', b.t('Lower target'))
                    .on('click', function () {
                        b.setTarget(d, -0.5);
                    });
                $root
                    .find('.mlv-plus')
                    .attr('aria-label', b.t('Raise target'))
                    .on('click', function () {
                        b.setTarget(d, 0.5);
                    });
                return function () {
                    var st = b.state(d);
                    $root.find('.mlv-temp').text(b.num(d.val('control-status.ambient_temperature'), 1) || '–');
                    $root.find('.mlv-state').html(b.chip(st, st.until ? b.t('until') + ' ' + st.until : ''));
                    $root.find('.mlv-target').text((b.num(b.target(d), 1) || '–') + ' °C');
                    $root.find('.mlv-minus, .mlv-plus').prop('disabled', !b.canSetTarget(d));
                    b.rememberMode(d);
                };
            });
        },

        /** Detail header: name, kind and reachability */
        title: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs, data) {
                var d = devs[0];
                $root.addClass('mlv-title');
                $root.html(
                    (data.detailView
                        ? '<a class="mlv-back" href="#' + b.esc(data.detailView) + '">← ' + b.esc(b.t('Back')) + '</a>'
                        : '') + '<h1></h1><span class="mlv-muted mlv-sub"></span>',
                );
                return function () {
                    var online = d.has(ID.unreachable) ? d.val(ID.unreachable) !== true : d.val(ID.legacyOnline) !== false;
                    $root.find('h1').text(b.name(d, data));
                    $root.find('.mlv-sub').text(b.kind(d) + ' · ' + b.t(online ? 'reachable' : 'unreachable'));
                };
            });
        },

        /** Detail: values in a grid */
        values: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs) {
                var d = devs[0];
                $root.addClass('mlv-values mlv-box');
                return function () {
                    var rows = [
                        [b.t('Current power'), b.powerText(d)],
                        [b.t('Heating'), b.heatingText(d)],
                    ];
                    if (d.has(ID.openWindow)) {
                        rows.push([
                            b.t('Open window'),
                            b.t(d.val(ID.openWindow) === 'Enabled active now' ? 'yes' : 'no'),
                        ]);
                    }
                    if (d.has(ID.childLock)) {
                        rows.push([b.t('Child lock'), b.t(d.val(ID.childLock) ? 'yes' : 'no')]);
                    }
                    $root.html(
                        rows
                            .map(function (r) {
                                return (
                                    '<div><span class="mlv-muted">' +
                                    b.esc(r[0]) +
                                    '</span><b>' +
                                    b.esc(r[1]) +
                                    '</b></div>'
                                );
                            })
                            .join(''),
                    );
                };
            });
        },

        /** Detail: operation mode (writes control-status.operation_mode) */
        mode: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs) {
                var d = devs[0];
                $root.addClass('mlv-mode');
                var $sel = $('<select class="mlv-select"></select>');
                MODES.forEach(function (m) {
                    $sel.append($('<option>').val(m).text(b.t(m)));
                });
                $root.append($('<label class="mlv-muted">').text(b.t('Operation mode')), $sel);
                $sel.on('change', function () {
                    vis.setValue(d.oid('control-status.operation_mode'), $sel.val());
                });
                return function () {
                    var m = String(d.val('control-status.operation_mode') || '');
                    if (MODES.indexOf(m) < 0 && m && !$sel.find('option[value="' + m + '"]').length) {
                        $sel.append($('<option>').val(m).text(m));
                    }
                    $sel.val(m);
                };
            });
        },

        /** Bands of one day: [{a, b, type}] for day d (0 = Monday) */
        dayBlocks: function (prog, day) {
            var start = day * 1440;
            var cuts = [start];
            prog.forEach(function (p) {
                if (p.m > start && p.m < start + 1440) {
                    cuts.push(p.m);
                }
            });
            cuts.push(start + 1440);
            var out = [];
            for (var i = 0; i < cuts.length - 1; i++) {
                out.push({ a: cuts[i], b: cuts[i + 1], type: b.typeAt(prog, cuts[i]) });
            }
            return out;
        },

        bandHtml: function (blocks, day, temps, withText) {
            var now = b.weekMinute();
            var html = blocks
                .map(function (bl) {
                    var w = ((bl.b - bl.a) / 1440) * 100;
                    var text = bl.type ? b.typeText(bl.type, temps) : '–';
                    return (
                        '<div class="mlv-bl mlv-c-' +
                        (bl.type || 'none') +
                        '" style="width:' +
                        w +
                        '%" title="' +
                        b.esc(b.hhmm(bl.a) + '–' + (bl.b % 1440 ? b.hhmm(bl.b) : '24:00') + ' ' + text) +
                        '">' +
                        (withText && w > 9 ? b.esc(text) : '') +
                        '</div>'
                    );
                })
                .join('');
            if (Math.floor(now / 1440) === day) {
                html += '<div class="mlv-now" style="left:' + ((now % 1440) / 1440) * 100 + '%"></div>';
            }
            return html;
        },

        devicesOf: function (data) {
            var list: string[] = [];
            for (var i = 1; i <= 8; i++) {
                var deviceOid = data['deviceOid' + i];
                if (deviceOid) {
                    list.push(deviceOid);
                }
            }
            return list;
        },

        /** Overview: today's band of every device */
        today: function (widgetID, view, data) {
            b.start(widgetID, data, b.devicesOf(data), function ($root, devs) {
                $root.addClass('mlv-today mlv-box');
                return function () {
                    var day = Math.floor(b.weekMinute() / 1440);
                    var html =
                        '<div class="mlv-thead"><b>' +
                        b.esc(b.t('Today')) +
                        '</b><span class="mlv-muted">0 – 24</span></div>';
                    devs.forEach(function (d) {
                        var mode = String(d.val('control-status.operation_mode') || '');
                        var blocks;
                        if (mode === 'Weekly program' && b.program(d).length) {
                            blocks = b.dayBlocks(b.program(d), day);
                        } else {
                            blocks = [{ a: day * 1440, b: (day + 1) * 1440, type: b.state(d).type }];
                        }
                        html +=
                            '<div class="mlv-trow"><span>' +
                            b.esc(b.name(d, {})) +
                            '</span><div class="mlv-band mlv-thin">' +
                            b.bandHtml(blocks, day, b.temps(d), false) +
                            '</div></div>';
                    });
                    html +=
                        '<div class="mlv-legend mlv-small">' +
                        TYPES.filter(function (t) {
                            return t !== 'AlwaysHeating';
                        })
                            .map(function (t) {
                                return '<span><i class="mlv-c-' + t + '"></i>' + b.esc(b.label(t)) + '</span>';
                            })
                            .join('') +
                        '</div>';
                    $root.html(html);
                };
            });
        },

        /** Overview: total power of all devices */
        summary: function (widgetID, view, data) {
            b.start(widgetID, data, b.devicesOf(data), function ($root, devs) {
                $root.addClass('mlv-summary');
                return function () {
                    var p = 0;
                    var incomplete = false;
                    devs.forEach(function (d) {
                        var value = d.val(ID.effectivePower);
                        if (
                            d.val(ID.powerStatus) !== 'ok' ||
                            typeof value !== 'number' ||
                            !isFinite(value)
                        ) {
                            incomplete = true;
                            return;
                        }
                        p += value;
                    });
                    $root.html(
                        '<div><span class="mlv-muted">' +
                            b.esc(b.t('Total power')) +
                            '</span><b>' +
                            // an external measurement is missing: the total is at least this
                            (incomplete ? '≥ ' : '') +
                            b.num(p, 0) +
                            ' W</b></div>',
                    );
                };
            });
        },

        /* ------------------------------------------------------------------ history chart */

        /**
         * Chart: room temperature and target (step line) on the left axis, current power as area on the right
         * axis; humidity (if the device has it) in a small panel below. 24 h or 7 days.
         */
        history: function (widgetID, view, data) {
            b.start(widgetID, data, [data.deviceOid], function ($root, devs, data) {
                var d = devs[0];
                var range = data.range === '7d' ? '7d' : '24h';
                $root.addClass('mlv-history mlv-box');
                $root.html(
                    '<div class="mlv-hhead"><b>' +
                        b.esc(b.t('History')) +
                        '</b><div class="mlv-seg">' +
                        '<button data-r="24h">' +
                        b.esc(b.t('24 h')) +
                        '</button><button data-r="7d">' +
                        b.esc(b.t('7 days')) +
                        '</button></div></div>' +
                        '<div class="mlv-hleg"></div><div class="mlv-chart"></div><div class="mlv-hnote mlv-muted"></div>',
                );
                var load = function () {
                    $root.find('.mlv-seg button').each(function () {
                        $(this).toggleClass('mlv-on', $(this).attr('data-r') === range);
                    });
                    b.historyLoad(d, data, range, function (series, notes) {
                        // the note first: it takes height from the chart, which is drawn to the remaining size
                        $root.find('.mlv-hnote').text(notes.join(' '));
                        b.historyDraw($root, d, series, range);
                    });
                };
                $root.find('.mlv-seg button').on('click', function () {
                    var selectedRange = $(this).attr('data-r');
                    if (selectedRange) {
                        range = selectedRange;
                    }
                    load();
                });
                load();
                // refresh every 5 minutes, not on every state change
                var timer = setInterval(function () {
                    if (!$.contains(document, $root[0])) {
                        return clearInterval(timer);
                    }
                    load();
                }, 300000);
                return null;
            });
        },

        historyInstance: function (data, cb) {
            if (data.historyInstance) {
                return cb(String(data.historyInstance).replace(/^system\.adapter\./, ''));
            }
            vis.conn.getObject('system.config', function (err, obj) {
                cb((obj && obj.common && obj.common.defaultHistory) || 'history.0');
            });
        },

        historyLoad: function (d, data, range, done) {
            var end = Date.now();
            var start = end - (range === '7d' ? 7 * 86400000 : 86400000);
            var ids: Record<string, string> = { temp: ID.temperature, target: ID.target, power: ID.effectivePower };
            // humidity only if the adapter provides it (Wi-Fi socket)
            if (d.has(ID.humidity)) {
                ids.hum = ID.humidity;
            }
            b.historyInstance(data, function (instance) {
                var keys = Object.keys(ids);
                var out: HistorySeries = {};
                var notes: string[] = [];
                var open = keys.length;
                keys.forEach(function (k) {
                    var opts: HistoryOptions = {
                        instance: instance,
                        start: start,
                        end: end,
                        ignoreNull: true,
                        timeout: 20000,
                        count: 50000,
                    };
                    // 24 h: the raw values (an aggregation would invent values and smooth the peaks away);
                    // 7 days: the mean per hour of the recorded values, the target stays raw (step line)
                    if (range === '7d' && k !== 'target') {
                        opts.aggregate = 'average';
                        opts.step = 3600000;
                    } else {
                        opts.aggregate = 'none';
                    }
                    vis.conn.getHistory(d.oid(ids[k]), opts, function (err, res) {
                        var pts = b.historyPoints(k, res);
                        b.historyBefore(d.oid(ids[k]), k, instance, start, pts, function (before, recorded) {
                            // recorded on change only: a value that did not change has no entry in the period, so
                            // the last one before it is held from the left edge to the first entry
                            if (before !== null) {
                                if (pts.length) {
                                    pts.unshift([pts[0][0], before]);
                                }
                                pts.unshift([start, before]);
                            }
                            // the last known value lasts until now
                            var cur = d.val(ids[k]);
                            var currentPowerAvailable = d.val(ID.powerStatus) === 'ok';
                            if (
                                (k !== 'power' || currentPowerAvailable) &&
                                cur !== null &&
                                !isNaN(Number(cur)) &&
                                (k !== 'target' || Number(cur) >= 5)
                            ) {
                                pts.push([end, Number(cur)]);
                            }
                            out[k] = pts;
                            if ((err || pts.length < 2) && k !== 'hum') {
                                notes.push(b.t(recorded ? 'No values' : 'No recording', d.oid(ids[k]), instance));
                            }
                            if (!--open) {
                                done(out, notes.slice(0, 1));
                            }
                        });
                    });
                });
            });
        },

        /** Usable history entries as sorted points; "Off" reports 0 °C as target: no target then */
        historyPoints: function (key, entries) {
            return (Array.isArray(entries) ? entries : [])
                .filter(function (p): p is HistoryEntry {
                    return (
                        !!p &&
                        p.val !== null &&
                        p.val !== undefined &&
                        !isNaN(Number(p.val)) &&
                        (key !== 'target' || Number(p.val) >= 5)
                    );
                })
                .map(function (p): HistoryPoint {
                    return [Number(p.ts), Number(p.val)];
                })
                .sort(function (x, y) {
                    return x[0] - y[0];
                });
        },

        /**
         * Last recorded value before the period, asked for only if the entries do not cover its start. Also tells
         * whether the recording is switched on; an old value of a recording switched off meanwhile is not used.
         */
        historyBefore: function (oid, key, instance, start, pts, done) {
            vis.conn.getObject(oid, function (objErr, obj) {
                var custom = (obj && obj.common && obj.common.custom) || {};
                var setting = custom[instance];
                if (objErr || !obj || !setting || setting.enabled !== true) {
                    return done(null, false);
                }
                // Check the recording setting before skipping the earlier-value query.
                if (pts.length && pts[0][0] <= start) {
                    return done(null, true);
                }
                var opts: HistoryOptions = {
                    instance: instance,
                    end: start,
                    ignoreNull: true,
                    timeout: 20000,
                    count: 1,
                    aggregate: 'none',
                    returnNewestEntries: true,
                };
                vis.conn.getHistory(oid, opts, function (err, res) {
                    var before = err ? [] : b.historyPoints(key, res);
                    done(before.length ? before[before.length - 1][1] : null, true);
                });
            });
        },

        /** Smallest of the steps 1, 2, 5, 10, 20, 50 ... that is not below the given distance */
        niceStep: function (distance) {
            var power = Math.pow(10, Math.max(0, Math.floor(Math.log(distance) / Math.LN10)));
            return [1, 2, 5, 10]
                .map(function (f) {
                    return f * power;
                })
                .filter(function (step) {
                    return step >= distance;
                })[0];
        },

        /** Axis around the values in whole steps (about four), so that every label is the value of its line */
        scale: function (min, max) {
            var step = b.niceStep((max - min) / 4);
            return { min: Math.floor(min / step) * step, max: Math.ceil(max / step) * step, step: step };
        },

        svg: function (tag, attrs) {
            var el = document.createElementNS(SVGNS, tag);
            Object.keys(attrs || {}).forEach(function (k) {
                el.setAttribute(k, String(attrs[k]));
            });
            return el as SVGElement;
        },

        historyDraw: function ($root, d, s, range) {
            var humidity = s.hum || [];
            var hasHum = humidity.length > 1;
            // the legend first, like the note: the chart is drawn to the height that is left
            var leg = [
                ['temp', b.t('Room temperature')],
                ['target', b.t('Target')],
                [
                    'power',
                    range === '7d' ? b.t('Current power') + ' (' + b.t('hourly mean') + ')' : b.t('Current power'),
                ],
            ];
            if (hasHum) {
                leg.push(['hum', b.t('Humidity')]);
            }
            $root.find('.mlv-hleg').html(
                leg
                    .map(function (l) {
                        return '<span><i class="mlv-k-' + l[0] + '"></i>' + b.esc(l[1]) + '</span>';
                    })
                    .join(''),
            );
            var $c = $root.find('.mlv-chart');
            var W = $c.width() || 600;
            var H = $c.height() || 200;
            var mainH = hasHum ? Math.round(H * 0.72) : H;
            var L = 40;
            var R = 46;
            var T = 8;
            var B = 20;
            var end = Date.now();
            var start = end - (range === '7d' ? 7 * 86400000 : 86400000);
            var x = function (ts: number): number {
                return L + ((ts - start) / (end - start)) * (W - L - R);
            };
            var svg = b.svg('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img' });
            var temps: number[] = ([] as HistoryPoint[]).concat(s.temp || [], s.target || []).map(function (p) {
                return p[1];
            });
            var tScale = b.scale(
                temps.length ? Math.min.apply(null, temps) - 1 : 15,
                temps.length ? Math.max.apply(null, temps) + 1 : 25,
            );
            var tmin = tScale.min;
            var tmax = tScale.max;
            var ticks = Math.round((tmax - tmin) / tScale.step);
            var pmax = Math.max(
                100,
                Math.max.apply(
                    null,
                    [0].concat(
                        (s.power || []).map(function (p) {
                            return p[1];
                        }),
                    ),
                ),
            );
            // both axes share the grid lines: steps of whole 50 W for the same number of lines
            pmax = Math.ceil(pmax / ticks / 50) * 50 * ticks;
            var yT = function (v: number): number {
                return T + (1 - (v - tmin) / (tmax - tmin)) * (mainH - T - B);
            };
            var yP = function (v: number): number {
                return T + (1 - v / pmax) * (mainH - T - B);
            };
            // grid and axes
            for (var i = 0; i <= ticks; i++) {
                var v = tmin + tScale.step * i;
                var yy = yT(v);
                svg.appendChild(b.svg('line', { x1: L, x2: W - R, y1: yy, y2: yy, class: 'mlv-grid' }));
                var lt = b.svg('text', { x: L - 6, y: yy + 4, 'text-anchor': 'end', class: 'mlv-axis' });
                lt.textContent = b.num(v, 0) + '°';
                svg.appendChild(lt);
                var rt = b.svg('text', { x: W - R + 6, y: yy + 4, class: 'mlv-axis' });
                rt.textContent = Math.round((pmax * i) / ticks) + ' W';
                svg.appendChild(rt);
            }
            // time labels
            var steps = range === '7d' ? 7 : 6;
            for (var j = 0; j <= steps; j++) {
                var ts = start + ((end - start) * j) / steps;
                var tx = b.svg('text', { x: x(ts), y: mainH - 4, 'text-anchor': 'middle', class: 'mlv-axis' });
                var dt = new Date(ts);
                tx.textContent =
                    range === '7d'
                        ? new Intl.DateTimeFormat(b.lang(), { weekday: 'short' }).format(dt)
                        : ('0' + dt.getHours()).slice(-2) + ':' + ('0' + dt.getMinutes()).slice(-2);
                svg.appendChild(tx);
            }
            var stepPath = function (pts: HistoryPoint[], y: (value: number) => number): string {
                var p = '';
                pts.forEach(function (q, k) {
                    var px = Math.max(L, x(q[0]));
                    if (!k) {
                        p += 'M' + px + ',' + y(q[1]);
                    } else {
                        p += 'H' + px + 'V' + y(q[1]);
                    }
                });
                return p;
            };
            var linePath = function (pts: HistoryPoint[], y: (value: number) => number): string {
                return pts
                    .map(function (q, k) {
                        return (k ? 'L' : 'M') + Math.max(L, x(q[0])) + ',' + y(q[1]);
                    })
                    .join('');
            };
            if (s.power && s.power.length > 1) {
                var pp = stepPath(s.power, yP);
                var first = Math.max(L, x(s.power[0][0]));
                svg.appendChild(b.svg('path', { d: pp + 'V' + yP(0) + 'H' + first + 'Z', class: 'mlv-s-power' }));
            }
            if (s.target && s.target.length > 1) {
                svg.appendChild(b.svg('path', { d: stepPath(s.target, yT), class: 'mlv-s-target' }));
            }
            if (s.temp && s.temp.length > 1) {
                svg.appendChild(b.svg('path', { d: linePath(s.temp, yT), class: 'mlv-s-temp' }));
            }
            if (hasHum) {
                var top = mainH + 6;
                var hH = H - top - 4;
                var yH = function (v: number): number {
                    return top + (1 - v / 100) * hH;
                };
                svg.appendChild(b.svg('line', { x1: L, x2: W - R, y1: yH(50), y2: yH(50), class: 'mlv-grid' }));
                var ht = b.svg('text', { x: L - 6, y: yH(50) + 4, 'text-anchor': 'end', class: 'mlv-axis' });
                ht.textContent = '50 %';
                svg.appendChild(ht);
                svg.appendChild(b.svg('path', { d: linePath(humidity, yH), class: 'mlv-s-hum' }));
            }
            $c.empty().append(svg);
        },
    };

    if (typeof vis !== 'undefined') {
        vis.binds.millheater = b;
        if (vis.editMode && typeof systemDictionary !== 'undefined') {
            var dict: Record<string, unknown> = {};
            var texts = window.millheaterTexts || {};
            Object.keys(texts).forEach(function (k) {
                dict[k] = texts[k];
            });
            dict.group_millheater = texts.group_mill;
            $.extend(true, systemDictionary, dict);
        }
    }
})();
