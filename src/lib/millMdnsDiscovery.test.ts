import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { normalizeHost } from "./utils";
import * as nodeTimers from "node:timers";
import * as fs from "node:fs";
import * as path from "node:path";
import { getMillDiscoveredHost } from "./millDiscoveryWorkflow";
import {
	getConfiguredMillDeviceMacAddresses,
	isLocalMillAddress,
	MILL_MDNS_DISCOVERY_TIMEOUT_MS,
	MAX_MILL_DEVICES,
	MillMdnsDiscovery,
	parseMillMdnsService,
	type DiscoveredMillDevice,
	type MillDiscoveryTimers,
} from "./millMdnsDiscovery";

const EXPECTED_MAC = "aabbccddeeff";
const testTimers: MillDiscoveryTimers<NodeJS.Timeout> = {
	schedule: (callback, delayMs) => nodeTimers.setTimeout(callback, delayMs),
	cancel: timer => nodeTimers.clearTimeout(timer),
};
const getConfiguredHostKeys = (hosts: readonly string[]): Set<string> =>
	new Set(hosts.map(host => normalizeHost(host, 80)));
type TestBrowser = EventEmitter & { stop(): void };

const ioPackageConfig = JSON.parse(fs.readFileSync(path.join(__dirname, "../../io-package.json"), "utf8")) as {
	instanceObjects: Array<{
		_id: string;
		type: string;
		common: { role: string; type: string; read: boolean; write: boolean; def: boolean };
	}>;
};

const adminConfig = JSON.parse(fs.readFileSync(path.join(__dirname, "../../admin/jsonConfig.json"), "utf8")) as {
	items: {
		discoverDevices: {
			type: string;
			command: string;
			useNative: boolean;
			jsonData: string;
			timeout: number;
			disabled: string;
		};
		_newlyDiscoveredHosts: {
			type: string;
			default: unknown;
			doNotSave: boolean;
			hidden: boolean;
			xs: number;
			sm: number;
			md: number;
			lg: number;
			xl: number;
		};
		discoveryRunningInfo: {
			type: string;
			text: string;
			hidden: string;
			dependsOnStates: { discoveryRunning: string };
		};
		devices: {
			items: Array<{ attr: string; type: string; hidden?: string }>;
			hidden: string;
			dependsOnStates: { discoveryRunning: string };
		};
	};
};

const validService = {
	type: "mill",
	protocol: "tcp",
	port: 80,
	addresses: ["fe80::1", "192.168.10.2"],
	txt: {
		id: "mill_panel_heater_AABBCCDDEEFF",
		name: "Panel Heater",
	},
};

describe("Admin discovery configuration", () => {
	it("uses a manual sendTo action and keeps discovery-only state out of the saved configuration", () => {
		assert.equal(adminConfig.items.discoverDevices.type, "sendTo");
		assert.equal(adminConfig.items.discoverDevices.command, "discoverMillDevices");
		assert.equal(adminConfig.items.discoverDevices.useNative, true);
		assert.equal(adminConfig.items.discoverDevices.timeout, 35_000);
		assert.equal(adminConfig.items.discoverDevices.disabled, "!_alive");
		assert.ok(adminConfig.items.discoverDevices.jsonData.includes("_newlyDiscoveredHosts"));

		assert.equal(adminConfig.items._newlyDiscoveredHosts.type, "chips");
		assert.deepEqual(adminConfig.items._newlyDiscoveredHosts.default, []);
		assert.equal(adminConfig.items._newlyDiscoveredHosts.doNotSave, true);
		assert.equal(adminConfig.items._newlyDiscoveredHosts.hidden, true);
		assert.deepEqual(
			[
				adminConfig.items._newlyDiscoveredHosts.xs,
				adminConfig.items._newlyDiscoveredHosts.sm,
				adminConfig.items._newlyDiscoveredHosts.md,
				adminConfig.items._newlyDiscoveredHosts.lg,
				adminConfig.items._newlyDiscoveredHosts.xl,
			],
			[12, 12, 12, 12, 12],
		);

		assert.equal(adminConfig.items.devices.items[0].attr, "discoveryStatus");
		const statusColumn = adminConfig.items.devices.items.find(item => item.attr === "discoveryStatus");
		assert.ok(statusColumn);
		assert.equal(statusColumn.type, "staticText");
		assert.ok(statusColumn.hidden?.includes("originalData.devices"));
		assert.equal(adminConfig.items.devices.dependsOnStates.discoveryRunning, ".info.discoveryRunning");
		assert.ok(adminConfig.items.devices.hidden.includes("_states.discoveryRunning"));
		assert.equal(adminConfig.items.discoveryRunningInfo.dependsOnStates.discoveryRunning, ".info.discoveryRunning");
		assert.ok(adminConfig.items.discoveryRunningInfo.text.includes("temporarily hidden"));

		const discoveryState = ioPackageConfig.instanceObjects.find(obj => obj._id === "info.discoveryRunning");
		assert.ok(discoveryState);
		assert.equal(discoveryState.type, "state");
		assert.equal(discoveryState.common.role, "indicator.working");
		assert.equal(discoveryState.common.read, true);
		assert.equal(discoveryState.common.write, false);
		assert.equal(discoveryState.common.def, false);
	});
});

describe("getConfiguredMillDeviceMacAddresses", () => {
	it("allows old MAC trees to be rediscovered when the current Admin draft is empty", () => {
		const result = getConfiguredMillDeviceMacAddresses(
			[
				{ id: EXPECTED_MAC, host: "", ownerHost: "192.168.10.2" },
				{ id: "112233445566", host: "", ownerHost: "" },
			],
			[],
		);

		assert.deepEqual([...result], []);
	});

	it("skips identities owned by configured devices but allows retired unconfigured trees to be rediscovered", () => {
		const result = getConfiguredMillDeviceMacAddresses(
			[
				{ id: EXPECTED_MAC, host: "", ownerHost: "192.168.10.2" },
				{ id: "112233445566", host: "", ownerHost: "192.168.10.3" },
				{ id: "a1b2c3d4e5f6", host: "192.168.10.4:80", ownerHost: "192.168.10.4" },
				{ id: "aabb00112233", host: "", ownerHost: "" },
			],
			getConfiguredHostKeys(["192.168.10.2", "192.168.10.4:80"]),
		);

		assert.deepEqual([...result], [EXPECTED_MAC, "a1b2c3d4e5f6", "aabb00112233"]);
	});
});

describe("isLocalMillAddress", () => {
	it("accepts private and link-local IPv4 addresses only", () => {
		for (const address of ["10.0.0.2", "172.16.0.2", "172.31.255.2", "192.168.10.2", "169.254.1.2"]) {
			assert.equal(isLocalMillAddress(address), true, address);
		}
		for (const address of [
			"127.0.0.1",
			"100.64.0.1",
			"192.0.2.10",
			"203.0.113.1",
			"224.0.0.1",
			"::1",
			"not-an-ip",
		]) {
			assert.equal(isLocalMillAddress(address), false, address);
		}
	});
});

describe("parseMillMdnsService", () => {
	it("parses a Mill service and normalizes its MAC address", () => {
		assert.deepEqual(parseMillMdnsService(validService), {
			macAddress: EXPECTED_MAC,
			address: "192.168.10.2",
			port: 80,
			name: "Panel Heater",
		} satisfies DiscoveredMillDevice);
	});

	it("rejects other service types and protocols", () => {
		assert.equal(parseMillMdnsService({ ...validService, type: "http" }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, protocol: "udp" }), undefined);
	});

	it("rejects malformed TXT identities, ports, public addresses and missing IPv4 addresses", () => {
		assert.equal(parseMillMdnsService({ ...validService, txt: { id: "mill_panel_heater_invalid" } }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, port: 0 }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, port: 65536 }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, addresses: ["203.0.113.1"] }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, addresses: ["fe80::1"] }), undefined);
		assert.equal(parseMillMdnsService(null), undefined);
	});

	it("keeps a non-default advertised API port in the configured host", () => {
		const candidate = parseMillMdnsService({ ...validService, port: 8080 });
		assert.ok(candidate);
		assert.equal(getMillDiscoveredHost(candidate), "192.168.10.2:8080");
	});
});

describe("MillMdnsDiscovery", () => {
	it("uses fresh browsers for four queries and deduplicates announcements by MAC address", async () => {
		const browsers: TestBrowser[] = [];
		const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
		const debugMessages: string[] = [];
		let created = 0;
		let destroyed = 0;
		let stopped = 0;
		const discovery = new MillMdnsDiscovery(
			{
				schedule: (callback, delayMs) => {
					scheduled.push({ callback, delayMs });
					return scheduled.length - 1;
				},
				cancel: () => undefined,
			},
			() => {
				created++;
				return {
					find: (options: unknown, onup?: (service: unknown) => void) => {
						assert.deepEqual(options, { type: "mill", protocol: "tcp" });
						const browser = new EventEmitter() as TestBrowser;
						browser.stop = () => stopped++;
						if (onup) {
							browser.on("up", onup);
						}
						browsers.push(browser);
						return browser;
					},
					destroy: (callback?: () => void) => {
						destroyed++;
						callback?.();
					},
				} as never;
			},
			message => debugMessages.push(message),
		);

		const result = discovery.scan(30_000);
		assert.equal(created, 1);
		assert.equal(browsers.length, 1);
		assert.deepEqual(
			scheduled.map(timer => timer.delayMs),
			[30_000, 1_000, 3_000, 7_000],
		);

		const incompleteService = { ...validService, addresses: [] };
		browsers[0].emit("up", incompleteService);
		const secondDevice = {
			...validService,
			txt: { ...validService.txt, id: "mill_panel_112233445566" },
		};
		browsers[0].emit("up", secondDevice);
		browsers[0].emit("srv-update", secondDevice);

		// Fresh browsers must be created at every retry, even for an already-known device.
		for (const timer of scheduled.slice(1)) {
			timer.callback();
		}
		assert.equal(browsers.length, 4);
		browsers[1].emit("up", validService);
		browsers[2].emit("up", validService);

		await discovery.stop();
		assert.equal((await result).length, 2);
		assert.equal(stopped, 4);
		assert.equal(destroyed, 1);
		assert.ok(
			debugMessages.some(
				message =>
					message.includes("announcements: up=4, srv-update=1, txt-update=0") &&
					message.includes("valid=4") &&
					message.includes("invalid=1") &&
					message.includes("duplicate=2") &&
					message.includes("candidate-limit=0") &&
					message.includes("missing IPv4 address=1"),
			),
		);
	});

	it("rejects discovery when the scan timeout cannot be scheduled", async () => {
		const timers: MillDiscoveryTimers<number> = {
			schedule: () => null,
			cancel: () => undefined,
		};
		let created = false;
		const discovery = new MillMdnsDiscovery<number>(timers, () => {
			created = true;
			throw new Error("Bonjour must not be created without a scan timeout.");
		});

		await assert.rejects(discovery.scan(), /Could not schedule the mDNS discovery timeout/);
		assert.equal(created, false);
	});

	it("rejects discovery and cleans up when a repeat-query timer cannot be scheduled", async () => {
		let scheduleCalls = 0;
		const cancelled: number[] = [];
		const timers: MillDiscoveryTimers<number> = {
			schedule: () => {
				scheduleCalls++;
				return scheduleCalls === 1 ? 1 : undefined;
			},
			cancel: timer => cancelled.push(timer),
		};
		let stopped = false;
		let destroyed = false;
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => {
			stopped = true;
		};
		const discovery = new MillMdnsDiscovery<number>(
			timers,
			() =>
				({
					find: () => browser,
					destroy: (callback?: () => void) => {
						destroyed = true;
						callback?.();
					},
				}) as never,
		);

		await assert.rejects(discovery.scan(), /Could not schedule the mDNS repeat query at 1000 ms/);
		assert.deepEqual(cancelled, [1]);
		assert.equal(stopped, true);
		assert.equal(destroyed, true);
	});

	it("collects candidates up to the configured device limit", async () => {
		let nextTimer = 0;
		const timers: MillDiscoveryTimers<number> = {
			schedule: () => ++nextTimer,
			cancel: () => undefined,
		};
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery<number>(
			timers,
			() =>
				({
					find: (_options: unknown, onup?: (service: unknown) => void) => {
						if (onup) {
							browser.on("up", onup);
						}
						return browser;
					},
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
		);

		const result = discovery.scan();
		for (let index = 0; index < MAX_MILL_DEVICES + 2; index++) {
			const macAddress = `aabbcc${index.toString(16).padStart(6, "0")}`;
			browser.emit("up", {
				...validService,
				txt: { ...validService.txt, id: `mill_panel_${macAddress}` },
			});
		}

		await discovery.stop();
		assert.equal((await result).length, MAX_MILL_DEVICES);
	});

	it("starts a fresh browser at each retry and stops all browsers when the window ends", async () => {
		const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
		const cancelled: number[] = [];
		const browsers: TestBrowser[] = [];
		const stoppedBrowsers = new Set<TestBrowser>();
		let destroyed = false;
		const timers: MillDiscoveryTimers<number> = {
			schedule: (callback, delayMs) => {
				scheduled.push({ callback, delayMs });
				return scheduled.length - 1;
			},
			cancel: timer => cancelled.push(timer),
		};
		const discovery = new MillMdnsDiscovery(
			timers,
			() =>
				({
					find: (_options: unknown, onup?: (service: unknown) => void) => {
						const browser = new EventEmitter() as TestBrowser;
						browser.stop = () => {
							stoppedBrowsers.add(browser);
						};
						if (onup) {
							browser.on("up", onup);
						}
						browsers.push(browser);
						return browser;
					},
					destroy: (callback?: () => void) => {
						destroyed = true;
						callback?.();
					},
				}) as never,
		);

		const result = discovery.scan();
		assert.deepEqual(
			scheduled.map(timer => timer.delayMs),
			[MILL_MDNS_DISCOVERY_TIMEOUT_MS, 1_000, 3_000, 7_000],
		);
		for (const timer of scheduled.slice(1)) {
			timer.callback();
		}
		assert.equal(browsers.length, 4);
		browsers[0].emit("up", validService);
		assert.equal(destroyed, false);

		scheduled[0].callback();
		assert.equal((await result).length, 1);
		assert.deepEqual(cancelled, [0, 1, 2, 3]);
		assert.equal(destroyed, true);
		assert.equal(stoppedBrowsers.size, 4);
	});

	it("cancels every retry when discovery is stopped early", async () => {
		const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
		const cancelled: number[] = [];
		const timers: MillDiscoveryTimers<number> = {
			schedule: (callback, delayMs) => {
				scheduled.push({ callback, delayMs });
				return scheduled.length - 1;
			},
			cancel: timer => cancelled.push(timer),
		};
		const browsers: TestBrowser[] = [];
		const discovery = new MillMdnsDiscovery(
			timers,
			() =>
				({
					find: () => {
						const browser = new EventEmitter() as TestBrowser;
						browser.stop = () => undefined;
						browsers.push(browser);
						return browser;
					},
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
		);

		const result = discovery.scan();
		assert.equal(browsers.length, 1);
		assert.deepEqual(
			scheduled.map(timer => timer.delayMs),
			[MILL_MDNS_DISCOVERY_TIMEOUT_MS, 1_000, 3_000, 7_000],
		);

		await discovery.stop();

		assert.deepEqual(cancelled, [0, 1, 2, 3]);
		assert.deepEqual(await result, []);
		for (const timer of scheduled.slice(1)) {
			timer.callback();
		}
		assert.equal(browsers.length, 1);
	});

	it("rejects discovery when Bonjour reports a socket error", async () => {
		let reportError!: (error: Error) => void;
		let destroyed = false;
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery(testTimers, onError => {
			reportError = onError;
			return {
				find: () => browser,
				destroy: (callback?: () => void) => {
					destroyed = true;
					callback?.();
				},
			} as never;
		});

		const result = discovery.scan(30_000);
		const rejected = assert.rejects(result, /socket error/);
		reportError(new Error("socket error"));
		await rejected;
		assert.equal(destroyed, true);
	});

	it("rejects discovery when the Bonjour instance cannot be created", async () => {
		const discovery = new MillMdnsDiscovery(testTimers, () => {
			throw new Error("bind failed");
		});
		await assert.rejects(discovery.scan(), /bind failed/);
	});

	it("rejects invalid timeouts and prevents reusing a discovery instance", async () => {
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() =>
				({
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
		);

		await assert.rejects(discovery.scan(0), /timeout must be between/);
		const result = discovery.scan(30_000);
		await discovery.stop();
		await result;
		await assert.rejects(discovery.scan(), /already been used/);
	});
});
