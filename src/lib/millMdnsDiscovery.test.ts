import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as nodeTimers from "node:timers";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	getConfiguredMillDeviceHostMap,
	getConfiguredMillDeviceMacAddresses,
	getMillDiscoveredHost,
	getMillDiscoveryRequestRejection,
	runMillDiscoveryWithStatus,
	isLocalMillAddress,
	normalizeMillHost,
	mergePendingDiscoveryHosts,
	MILL_MDNS_DISCOVERY_TIMEOUT_MS,
	MAX_MILL_DEVICES,
	MillMdnsDiscovery,
	parseMillMdnsService,
	verifyAndMergeMillDevices,
	verifyMillApiDevice,
	type DiscoveredMillDevice,
	type MillDiscoveryTimers,
	type VerifiedMillDevice,
} from "./millMdnsDiscovery";

const EXPECTED_MAC = "aabbccddeeff";
const testTimers: MillDiscoveryTimers<NodeJS.Timeout> = {
	schedule: (callback, delayMs) => nodeTimers.setTimeout(callback, delayMs),
	cancel: timer => nodeTimers.clearTimeout(timer),
};
const getConfiguredHostKeys = (rows: unknown): Set<string> => new Set(getConfiguredMillDeviceHostMap(rows).keys());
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

describe("runMillDiscoveryWithStatus", () => {
	it("sets and clears the running state when discovery succeeds", async () => {
		const states: boolean[] = [];
		const result = await runMillDiscoveryWithStatus(
			running => {
				states.push(running);
				return Promise.resolve();
			},
			() => Promise.resolve("completed"),
			() => assert.fail("A successful status reset must not report an error."),
		);

		assert.equal(result, "completed");
		assert.deepEqual(states, [true, false]);
	});

	it("clears the running state when discovery fails", async () => {
		const states: boolean[] = [];
		await assert.rejects(
			runMillDiscoveryWithStatus(
				running => {
					states.push(running);
					return Promise.resolve();
				},
				() => Promise.reject(new Error("discovery failed")),
				() => assert.fail("A successful status reset must not report an error."),
			),
			/discovery failed/,
		);
		assert.deepEqual(states, [true, false]);
	});

	it("clears the running state even when enabling it fails", async () => {
		const states: boolean[] = [];
		await assert.rejects(
			runMillDiscoveryWithStatus(
				running => {
					states.push(running);
					return running ? Promise.reject(new Error("could not set running state")) : Promise.resolve();
				},
				() => Promise.reject(new Error("Discovery must not start when status setup fails.")),
				() => assert.fail("The status reset should succeed."),
			),
			/could not set running state/,
		);
		assert.deepEqual(states, [true, false]);
	});

	it("reports a status reset error without replacing the discovery result", async () => {
		const reported: unknown[] = [];
		const result = await runMillDiscoveryWithStatus(
			running => (!running ? Promise.reject(new Error("could not clear running state")) : Promise.resolve()),
			() => Promise.resolve("completed"),
			error => reported.push(error),
		);

		assert.equal(result, "completed");
		assert.equal(reported.length, 1);
		assert.match(String(reported[0]), /could not clear running state/);
	});
});

describe("getMillDiscoveryRequestRejection", () => {
	it("rejects malformed requests, shutdown, concurrent searches and the device limit", () => {
		assert.equal(getMillDiscoveryRequestRejection(null, false, false), "invalidDiscoveryRequest");
		assert.equal(getMillDiscoveryRequestRejection({ devices: {} }, false, false), "invalidDiscoveryRequest");
		assert.equal(getMillDiscoveryRequestRejection({ devices: [] }, true, false), "discoveryCancelled");
		assert.equal(getMillDiscoveryRequestRejection({ devices: [] }, false, true), "discoveryAlreadyRunning");
		assert.equal(
			getMillDiscoveryRequestRejection(
				{ devices: Array.from({ length: MAX_MILL_DEVICES }, () => ({})) },
				false,
				false,
			),
			"deviceLimitReached",
		);
		assert.equal(getMillDiscoveryRequestRejection({ devices: [] }, false, false), undefined);
	});
});

describe("normalizeMillHost", () => {
	it("treats omitted and explicit default ports as the same API endpoint", () => {
		assert.equal(normalizeMillHost("192.168.10.2"), "192.168.10.2:80");
		assert.equal(normalizeMillHost("192.168.10.2:80"), "192.168.10.2:80");
		assert.equal(normalizeMillHost("MILL-HEATER.LOCAL"), "mill-heater.local:80");
	});
});

describe("getConfiguredMillDeviceHostMap", () => {
	it("extracts valid hosts from unsaved Admin rows and normalizes endpoint keys", () => {
		const result = getConfiguredMillDeviceHostMap([
			{ host: "  MILL-HEATER.LOCAL  " },
			{ host: "http://invalid.local" },
			{ host: 123 },
			null,
		]);

		assert.deepEqual([...result.entries()], [["mill-heater.local:80", "MILL-HEATER.LOCAL"]]);
	});

	it("treats a hostname with and without the explicit default port as one endpoint", () => {
		const result = getConfiguredMillDeviceHostMap([
			{ host: "MILL-HEATER.LOCAL" },
			{ host: "mill-heater.local:80" },
		]);

		assert.deepEqual([...result.entries()], [["mill-heater.local:80", "mill-heater.local:80"]]);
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
			getConfiguredHostKeys([{ host: "192.168.10.2" }, { host: "192.168.10.4:80" }]),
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

	it("rejects API verification when its timeout cannot be scheduled", async () => {
		let receivedRequests = 0;
		await startServer(() => {
			receivedRequests++;
		});

		for (const missingTimer of [null, undefined]) {
			const timers: MillDiscoveryTimers<number> = {
				schedule: () => missingTimer,
				cancel: () => undefined,
			};
			await assert.rejects(
				verifyMillApiDevice(host, EXPECTED_MAC, 1_000, timers),
				/Could not schedule the Mill API verification timeout/,
			);
		}

		assert.equal(receivedRequests, 0);
	});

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

		const result = await verifyAndMergeMillDevices(
			candidates,
			configured,
			getConfiguredHostKeys(configured),
			[],
			1_000,
			84,
			testTimers,
		);
		assert.equal(result.devices.length, 2);
		assert.deepEqual(result.newlyDiscoveredHosts, [host]);
		assert.equal(result.skippedConfiguredHosts, 1);
		assert.equal(result.skippedKnownMacs, 0);
		assert.equal(result.rejectedCandidates, 0);
		assert.equal((result.devices[1] as { userDefinedName: string }).userDefinedName, "Hallway");
	});

	it("rejects an invalid candidate without aborting other device verification", async () => {
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(
				JSON.stringify({
					status: "ok",
					name: "Mill HeaterGen3Panel",
					mac_address: "AA:BB:CC:DD:EE:FF",
				}),
			);
		});

		const candidates: DiscoveredMillDevice[] = [
			{ macAddress: EXPECTED_MAC, address: "127.0.0.1", port: 0, name: "Invalid candidate" },
			{ macAddress: EXPECTED_MAC, address: "127.0.0.1", port: Number(host.split(":")[1]), name: "Panel" },
		];
		const result = await verifyAndMergeMillDevices(
			candidates,
			[],
			getConfiguredHostKeys([]),
			[],
			1_000,
			84,
			testTimers,
		);

		assert.equal(result.devices.length, 1);
		assert.equal(result.rejectedCandidates, 1);
		assert.deepEqual(result.rejectedCandidateReasons, { "invalid candidate": 1 });
	});

	it("treats an explicit default port as the same configured host", async () => {
		const candidates: DiscoveredMillDevice[] = [
			{ macAddress: EXPECTED_MAC, address: "192.168.10.2", port: 80, name: "Panel" },
		];
		const configured = [{ userDefinedName: "Existing", host: "192.168.10.2:80", pollWhenOff: true }];

		const result = await verifyAndMergeMillDevices(
			candidates,
			configured,
			getConfiguredHostKeys(configured),
			[],
			1_000,
			84,
			testTimers,
		);
		assert.deepEqual(result.devices, configured);
		assert.deepEqual(result.newlyDiscoveredHosts, []);
		assert.equal(result.skippedConfiguredHosts, 1);
	});

	it("skips a MAC address that already exists in the adapter's device tree", async () => {
		const candidates: DiscoveredMillDevice[] = [
			{ macAddress: EXPECTED_MAC, address: "192.168.10.2", port: 80, name: "Panel" },
		];
		const configured = [{ userDefinedName: "Existing", host: "192.168.10.9", pollWhenOff: true }];

		const result = await verifyAndMergeMillDevices(
			candidates,
			configured,
			getConfiguredHostKeys(configured),
			[EXPECTED_MAC],
			1_000,
			84,
			testTimers,
		);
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
		const result = await verifyAndMergeMillDevices(
			[candidate],
			[],
			getConfiguredHostKeys([]),
			[],
			1_000,
			84,
			testTimers,
		);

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
