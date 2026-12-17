import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as nodeTimers from "node:timers";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	getConfiguredMillDeviceMacAddresses,
	getMillDiscoveredHost,
	isLocalMillAddress,
	normalizeMillHost,
	mergePendingDiscoveryHosts,
	MAX_MDNS_CANDIDATES,
	MAX_MDNS_VERIFICATIONS,
	MILL_MDNS_DISCOVERY_TIMEOUT_MS,
	MillMdnsDiscovery,
	parseMillMdnsService,
	getMdnsIPv4Interfaces,
	verifyAndMergeMillDevices,
	verifyMillApiDevice,
	type DiscoveredMillDevice,
	type MdnsNetworkInterface,
	type MillDiscoveryTimers,
	type VerifiedMillDevice,
} from "./millMdnsDiscovery";

const EXPECTED_MAC = "aabbccddeeff";
const TEST_INTERFACES: MdnsNetworkInterface[] = [{ name: "test0", address: "192.0.2.10" }];
const getTestInterfaces = (): MdnsNetworkInterface[] => TEST_INTERFACES;
const testTimers: MillDiscoveryTimers<NodeJS.Timeout> = {
	schedule: (callback, delayMs) => nodeTimers.setTimeout(callback, delayMs),
	cancel: timer => nodeTimers.clearTimeout(timer),
};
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
		discoverDevices: { type: string; command: string; useNative: boolean; jsonData: string; timeout: number };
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
		assert.equal(adminConfig.items.discoverDevices.timeout, 25_000);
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

describe("normalizeMillHost", () => {
	it("treats omitted and explicit default ports as the same API endpoint", () => {
		assert.equal(normalizeMillHost("192.168.10.2"), "192.168.10.2:80");
		assert.equal(normalizeMillHost("192.168.10.2:80"), "192.168.10.2:80");
		assert.equal(normalizeMillHost("MILL-HEATER.LOCAL"), "mill-heater.local:80");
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
			["192.168.10.2", "192.168.10.4:80"],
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

describe("getMdnsIPv4Interfaces", () => {
	it("selects one non-loopback, non-link-local IPv4 address per interface", () => {
		const interfaces = {
			lo: [
				{
					address: "127.0.0.1",
					netmask: "255.0.0.0",
					family: "IPv4",
					mac: "00:00:00:00:00:00",
					internal: true,
					cidr: "127.0.0.1/8",
				},
			],
			eth0: [
				{
					address: "fe80::1",
					netmask: "ffff:ffff:ffff:ffff::",
					family: "IPv6",
					mac: "00:00:00:00:00:00",
					internal: false,
					cidr: "fe80::1/64",
					scopeid: 1,
				},
				{
					address: "192.0.2.10",
					netmask: "255.255.255.0",
					family: "IPv4",
					mac: "00:00:00:00:00:01",
					internal: false,
					cidr: "192.0.2.10/24",
				},
				{
					address: "192.0.2.11",
					netmask: "255.255.255.0",
					family: "IPv4",
					mac: "00:00:00:00:00:01",
					internal: false,
					cidr: "192.0.2.11/24",
				},
			],
			wlan0: [
				{
					address: "198.51.100.10",
					netmask: "255.255.255.0",
					family: "IPv4",
					mac: "00:00:00:00:00:02",
					internal: false,
					cidr: "198.51.100.10/24",
				},
			],
			linklocal0: [
				{
					address: "169.254.1.2",
					netmask: "255.255.0.0",
					family: "IPv4",
					mac: "00:00:00:00:00:03",
					internal: false,
					cidr: "169.254.1.2/16",
				},
			],
		} as unknown as Parameters<typeof getMdnsIPv4Interfaces>[0];

		assert.deepEqual(getMdnsIPv4Interfaces(interfaces), [
			{ name: "eth0", address: "192.0.2.10" },
			{ name: "wlan0", address: "198.51.100.10" },
		]);
	});
});

describe("MillMdnsDiscovery", () => {
	it("starts a browser on every interface and deduplicates devices found on multiple interfaces", async () => {
		const browsers = new Map<string, TestBrowser>();
		const created: string[] = [];
		const destroyed: string[] = [];
		const discovery = new MillMdnsDiscovery(
			testTimers,
			(interfaceAddress, _onError) => {
				const browser = new EventEmitter() as TestBrowser;
				browser.stop = () => undefined;
				browsers.set(interfaceAddress, browser);
				created.push(interfaceAddress);
				return {
					find: () => browser,
					destroy: (callback?: () => void) => {
						destroyed.push(interfaceAddress);
						callback?.();
					},
				} as never;
			},
			undefined,
			() => [
				{ name: "eth0", address: "192.0.2.10" },
				{ name: "wlan0", address: "198.51.100.10" },
			],
		);

		const result = discovery.scan(30_000);
		assert.deepEqual(created, ["192.0.2.10", "198.51.100.10"]);

		browsers.get("192.0.2.10")?.emit("up", validService);
		browsers.get("198.51.100.10")?.emit("up", validService);
		browsers.get("198.51.100.10")?.emit("up", {
			...validService,
			txt: { ...validService.txt, id: "mill_panel_112233445566" },
		});

		await discovery.stop();

		assert.equal((await result).length, 2);
		assert.deepEqual(destroyed.sort(), ["192.0.2.10", "198.51.100.10"]);
	});

	it("collects service announcements for the full discovery window and closes all resources", async () => {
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
		const destroyed: string[] = [];
		const discovery = new MillMdnsDiscovery(
			timers,
			(interfaceAddress, _onError) => {
				const browser = new EventEmitter() as TestBrowser;
				browser.stop = () => undefined;
				browsers.push(browser);
				return {
					find: () => browser,
					destroy: (callback?: () => void) => {
						destroyed.push(interfaceAddress);
						callback?.();
					},
				} as never;
			},
			undefined,
			() => [
				{ name: "eth0", address: "192.0.2.10" },
				{ name: "wlan0", address: "198.51.100.10" },
			],
		);

		const result = discovery.scan();
		assert.equal(scheduled.length, 1);
		assert.equal(scheduled[0].delayMs, MILL_MDNS_DISCOVERY_TIMEOUT_MS);
		assert.equal(browsers.length, 2);

		browsers[0].emit("up", validService);
		// Receiving the first device must not shorten the discovery window.
		assert.equal(scheduled.length, 1);

		browsers[1].emit("up", {
			...validService,
			txt: { ...validService.txt, id: "mill_panel_112233445566" },
		});
		scheduled[0].callback();

		assert.equal((await result).length, 2);
		assert.deepEqual(cancelled, [0]);
		assert.deepEqual(destroyed.sort(), ["192.0.2.10", "198.51.100.10"]);
	});

	it("rejects discovery when no usable IPv4 interface is available", async () => {
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() => {
				throw new Error("Bonjour must not be created without an interface.");
			},
			undefined,
			() => [],
		);

		await assert.rejects(discovery.scan(), /No usable IPv4 network interfaces are available/);
	});

	it("continues discovery when one interface cannot be initialized", async () => {
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery(
			testTimers,
			(interfaceAddress, _onError) => {
				if (interfaceAddress === "192.0.2.10") {
					throw Object.assign(new Error("bind failed"), { code: "EADDRNOTAVAIL" });
				}
				return {
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				} as never;
			},
			undefined,
			() => [
				{ name: "eth0", address: "192.0.2.10" },
				{ name: "wlan0", address: "198.51.100.10" },
			],
		);

		const result = discovery.scan(30_000);
		browser.emit("up", validService);
		await discovery.stop();

		assert.equal((await result).length, 1);
	});

	it("rejects discovery when every interface fails to initialize", async () => {
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() => {
				throw Object.assign(new Error("bind failed"), { code: "EADDRNOTAVAIL" });
			},
			undefined,
			getTestInterfaces,
		);

		await assert.rejects(discovery.scan(), /Could not start mDNS discovery on any available network interface/);
	});

	it("continues discovery when one interface reports a socket error", async () => {
		const browsers = new Map<string, TestBrowser>();
		let reportError!: (error: Error) => void;
		const discovery = new MillMdnsDiscovery(
			testTimers,
			(interfaceAddress, onError) => {
				const browser = new EventEmitter() as TestBrowser;
				browser.stop = () => undefined;
				browsers.set(interfaceAddress, browser);
				if (interfaceAddress === "192.0.2.10") {
					reportError = onError;
				}
				return {
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				} as never;
			},
			undefined,
			() => [
				{ name: "eth0", address: "192.0.2.10" },
				{ name: "wlan0", address: "198.51.100.10" },
			],
		);

		const result = discovery.scan(30_000);
		reportError(new Error("socket error"));
		await new Promise(resolve => setImmediate(resolve));
		browsers.get("198.51.100.10")?.emit("up", validService);
		await discovery.stop();

		assert.equal((await result).length, 1);
	});

	it("rejects discovery and closes every socket when all interfaces report errors", async () => {
		const reportedErrors: ((error: Error) => void)[] = [];
		const destroyed: string[] = [];
		const discovery = new MillMdnsDiscovery(
			testTimers,
			(interfaceAddress, onError) => {
				reportedErrors.push(onError);
				const browser = new EventEmitter() as TestBrowser;
				browser.stop = () => undefined;
				return {
					find: () => browser,
					destroy: (callback?: () => void) => {
						destroyed.push(interfaceAddress);
						callback?.();
					},
				} as never;
			},
			undefined,
			() => [
				{ name: "eth0", address: "192.0.2.10" },
				{ name: "wlan0", address: "198.51.100.10" },
			],
		);

		const result = discovery.scan(30_000);
		const rejected = assert.rejects(result, /failed on every available network interface/);
		reportedErrors[0](new Error("first socket error"));
		reportedErrors[1](new Error("second socket error"));

		await rejected;
		assert.deepEqual(destroyed.sort(), ["192.0.2.10", "198.51.100.10"]);
	});

	it("logs valid and rejected service announcements without exposing interface addresses", async () => {
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const messages: string[] = [];
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() =>
				({
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
			message => messages.push(message),
			getTestInterfaces,
		);

		const result = discovery.scan(30_000);
		browser.emit("up", validService);
		browser.emit("up", { ...validService, txt: { ...validService.txt, id: "mill_panel_invalid" } });
		await discovery.stop();
		await result;

		assert.ok(messages.some(message => message.includes("up event on interface")));
		assert.ok(messages.some(message => message.includes('ignored up event on interface "test0" (invalid TXT id)')));
		assert.ok(messages.some(message => message.includes("scan completed with 1 unique candidate(s)")));
	});

	it("reports socket readiness, multicast warnings and received Mill responses", async () => {
		const mdns = new EventEmitter();
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const messages: string[] = [];
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() =>
				({
					server: { mdns },
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
			message => messages.push(message),
			getTestInterfaces,
		);

		const result = discovery.scan(30_000);
		mdns.emit("ready");
		mdns.emit("networkInterface");
		mdns.emit("warning", Object.assign(new Error("multicast setup warning"), { code: "ENETUNREACH" }));
		mdns.emit("packet", { type: "query", answers: [] });
		mdns.emit("packet", { type: "response", answers: [{ type: "PTR", name: "_mill._tcp.local." }] });
		mdns.emit("packet", { type: "response", answers: [{ type: "PTR", name: "_http._tcp.local." }] });

		await discovery.stop();
		await result;

		assert.ok(messages.some(message => message.includes("UDP socket bound on interface")));
		assert.ok(messages.some(message => message.includes("multicast membership ready on interface")));
		assert.ok(
			messages.some(
				message => message.includes("multicast warning on interface") && message.includes("ENETUNREACH"),
			),
		);

		const summary = messages.find(message => message.includes("UDP diagnostics on interface"));
		assert.ok(summary);
		assert.ok(summary.includes("socket bound=true"));
		assert.ok(summary.includes("multicast membership ready=true"));
		assert.ok(summary.includes("received packets=3"));
		assert.ok(summary.includes("DNS responses=2"));
		assert.ok(summary.includes("Mill service responses=1"));
		assert.ok(summary.includes("warnings=1 (ENETUNREACH)"));
	});

	it("limits candidates to four batches of API verifications", async () => {
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() =>
				({
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
			undefined,
			getTestInterfaces,
		);

		const result = discovery.scan(30_000);
		for (let index = 0; index < MAX_MDNS_CANDIDATES + 5; index++) {
			const macAddress = (index + 1).toString(16).padStart(12, "0");
			browser.emit("up", {
				...validService,
				txt: { ...validService.txt, id: `mill_panel_${macAddress}` },
			});
		}
		await discovery.stop();

		assert.equal(MAX_MDNS_CANDIDATES, MAX_MDNS_VERIFICATIONS * 4);
		assert.equal((await result).length, MAX_MDNS_CANDIDATES);
	});

	it("rejects a second scan on the same discovery instance", async () => {
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() =>
				({
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
			undefined,
			getTestInterfaces,
		);

		const result = discovery.scan(30_000);
		await discovery.stop();
		await result;
		await assert.rejects(discovery.scan(), /already been used/);
	});

	it("stops and releases all resources when the discovery window expires", async () => {
		const browsers: TestBrowser[] = [];
		const destroyed: string[] = [];
		const discovery = new MillMdnsDiscovery(
			testTimers,
			interfaceAddress => {
				const browser = new EventEmitter() as TestBrowser;
				browser.stop = () => undefined;
				browsers.push(browser);
				return {
					find: () => browser,
					destroy: (callback?: () => void) => {
						destroyed.push(interfaceAddress);
						callback?.();
					},
				} as never;
			},
			undefined,
			() => [
				{ name: "eth0", address: "192.0.2.10" },
				{ name: "wlan0", address: "198.51.100.10" },
			],
		);

		const result = discovery.scan(100);
		assert.equal(browsers.length, 2);
		assert.deepEqual(await result, []);
		assert.deepEqual(destroyed.sort(), ["192.0.2.10", "198.51.100.10"]);
	});

	it("rejects a scan when the same discovery instance is reused", async () => {
		const browser = new EventEmitter() as TestBrowser;
		browser.stop = () => undefined;
		const discovery = new MillMdnsDiscovery(
			testTimers,
			() =>
				({
					find: () => browser,
					destroy: (callback?: () => void) => callback?.(),
				}) as never,
			undefined,
			getTestInterfaces,
		);

		await discovery.stop();
		await assert.rejects(discovery.scan(), /already been used/);
	});
});

describe("verifyMillApiDevice", () => {
	let server: http.Server | undefined;
	let host = "";

	const startServer = async (
		handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
	): Promise<void> => {
		server = http.createServer(handler);
		await new Promise<void>((resolve, reject) => {
			server?.once("error", reject);
			server?.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		assert.ok(address && typeof address === "object");
		host = `127.0.0.1:${address.port}`;
	};

	const closeServer = async (): Promise<void> => {
		const currentServer = server;
		if (currentServer?.listening) {
			const closePromise = new Promise<void>((resolve, reject) => {
				currentServer.close(error => (error ? reject(error) : resolve()));
			});
			// Close active requests as well as stopping the listener.
			currentServer.closeAllConnections();
			await closePromise;
		}
		server = undefined;
	};

	afterEach(async () => closeServer());

	const verify = (
		requestHost: string,
		expectedMac: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<VerifiedMillDevice> => verifyMillApiDevice(requestHost, expectedMac, timeoutMs, testTimers, signal);

	it("accepts a /status response that confirms the advertised MAC", async () => {
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					status: "ok",
					name: "Mill HeaterGen3Panel",
					custom_name: "Living room",
					mac_address: "AA:BB:CC:DD:EE:FF",
				}),
			);
		});

		assert.deepEqual(await verify(host, EXPECTED_MAC, 1_000), {
			macAddress: EXPECTED_MAC,
			modelName: "Mill HeaterGen3Panel",
			customName: "Living room",
		});
	});

	it("rejects an API response whose MAC differs from the mDNS identity", async () => {
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					status: "ok",
					name: "Mill HeaterGen3Panel",
					mac_address: "11:22:33:44:55:66",
				}),
			);
		});

		await assert.rejects(verify(host, EXPECTED_MAC, 1_000), /does not match/);
	});

	it("rejects non-success HTTP responses and malformed API payloads", async () => {
		await startServer((_request, response) => {
			response.writeHead(503);
			response.end("unavailable");
		});
		await assert.rejects(verify(host, EXPECTED_MAC, 1_000), /HTTP 503/);

		await closeServer();
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end("{invalid");
		});
		await assert.rejects(verify(host, EXPECTED_MAC, 1_000), /JSON/);
	});

	it("times out when the Mill API does not send a response", async () => {
		await startServer(() => undefined);

		await assert.rejects(verify(host, EXPECTED_MAC, 50), /Timeout verifying the Mill device/);
	});

	it("rejects a status response that exceeds the maximum allowed size", async () => {
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(Buffer.alloc(64 * 1024 + 1, 0x20));
		});

		await assert.rejects(verify(host, EXPECTED_MAC, 1_000), /exceeds the allowed size/);
	});

	it("cancels a request when its signal is aborted after the request starts", async () => {
		let requestStarted!: () => void;
		const requestStartedPromise = new Promise<void>(resolve => {
			requestStarted = resolve;
		});

		await startServer(() => requestStarted());

		const controller = new AbortController();
		const pending = verify(host, EXPECTED_MAC, 10_000, controller.signal);

		// Abort only after the server has received the HTTP request.
		await requestStartedPromise;
		controller.abort();

		await assert.rejects(pending, /cancelled/);
	});

	it("rejects an already-aborted request and invalid addresses", async () => {
		const controller = new AbortController();
		controller.abort();

		await assert.rejects(verify("127.0.0.1:80", EXPECTED_MAC, 1_000, controller.signal), /cancelled/);
		await assert.rejects(verify("http://127.0.0.1", EXPECTED_MAC, 1_000), /Invalid/);
	});

	it("appends only API-verified devices and skips configured hosts and MACs", async () => {
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					status: "ok",
					name: "Mill HeaterGen3Panel",
					custom_name: "Hallway",
					mac_address: "AA:BB:CC:DD:EE:FF",
				}),
			);
		});

		const candidates: DiscoveredMillDevice[] = [
			{ macAddress: EXPECTED_MAC, address: "127.0.0.1", port: Number(host.split(":")[1]), name: "Panel" },
			{ macAddress: EXPECTED_MAC, address: "127.0.0.1", port: Number(host.split(":")[1]), name: "Duplicate" },
		];
		const configured = [{ userDefinedName: "Existing", host: "192.168.10.9", pollWhenOff: true }];

		const result = await verifyAndMergeMillDevices(candidates, configured, [], 1_000, 84, testTimers);
		assert.equal(result.devices.length, 2);
		assert.deepEqual(result.newlyDiscoveredHosts, [host]);
		assert.equal(result.skippedConfiguredHosts, 1);
		assert.equal(result.skippedKnownMacs, 0);
		assert.equal(result.rejectedCandidates, 0);
		assert.equal((result.devices[1] as { userDefinedName: string }).userDefinedName, "Hallway");
	});

	it("treats an explicit default port as the same configured host", async () => {
		const candidates: DiscoveredMillDevice[] = [
			{ macAddress: EXPECTED_MAC, address: "192.168.10.2", port: 80, name: "Panel" },
		];
		const configured = [{ userDefinedName: "Existing", host: "192.168.10.2:80", pollWhenOff: true }];

		const result = await verifyAndMergeMillDevices(candidates, configured, [], 1_000, 84, testTimers);
		assert.deepEqual(result.devices, configured);
		assert.deepEqual(result.newlyDiscoveredHosts, []);
		assert.equal(result.skippedConfiguredHosts, 1);
	});

	it("skips a MAC address that already exists in the adapter's device tree", async () => {
		const candidates: DiscoveredMillDevice[] = [
			{ macAddress: EXPECTED_MAC, address: "192.168.10.2", port: 80, name: "Panel" },
		];
		const configured = [{ userDefinedName: "Existing", host: "192.168.10.9", pollWhenOff: true }];

		const result = await verifyAndMergeMillDevices(candidates, configured, [EXPECTED_MAC], 1_000, 84, testTimers);
		assert.deepEqual(result.devices, configured);
		assert.deepEqual(result.newlyDiscoveredHosts, []);
		assert.equal(result.skippedKnownMacs, 1);
	});

	it("aggregates verification failures by safe diagnostic category", async () => {
		await startServer((_request, response) => {
			response.writeHead(503);
			response.end("unavailable");
		});

		const candidate: DiscoveredMillDevice = {
			macAddress: EXPECTED_MAC,
			address: "127.0.0.1",
			port: Number(host.split(":")[1]),
			name: "Panel",
		};
		const result = await verifyAndMergeMillDevices([candidate], [], [], 1_000, 84, testTimers);

		assert.equal(result.rejectedCandidates, 1);
		assert.deepEqual(result.rejectedCandidateReasons, { "HTTP 503": 1 });
	});

	it("keeps new-device markers only while the matching row is not saved or removed", () => {
		const rows = [{ host: "192.168.10.2" }, { host: "192.168.10.3" }];
		assert.deepEqual(mergePendingDiscoveryHosts(rows, ["192.168.10.2", "192.168.10.99"], ["192.168.10.3"]), [
			"192.168.10.2",
			"192.168.10.3",
		]);
		assert.deepEqual(mergePendingDiscoveryHosts(rows, [], []), []);
		assert.deepEqual(mergePendingDiscoveryHosts([{ host: "192.168.10.2:80" }], ["192.168.10.2"], []), [
			"192.168.10.2:80",
		]);
	});
});
