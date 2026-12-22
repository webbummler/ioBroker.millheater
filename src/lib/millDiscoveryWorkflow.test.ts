import * as assert from "node:assert/strict";
import * as http from "node:http";
import * as nodeTimers from "node:timers";
import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeHost } from "./utils";
import {
	getMillDiscoveredHost,
	getMillDiscoveryRequestRejection,
	mergePendingDiscoveryHosts,
	runMillDiscoveryWithStatus,
	verifyAndMergeMillDevices,
	verifyMillApiDevice,
	type VerifiedMillDevice,
} from "./millDiscoveryWorkflow";
import {
	MAX_DISCOVERY_VERIFICATIONS,
	MAX_MILL_DEVICES,
	MILL_DISCOVERY_ADMIN_TIMEOUT_MS,
	MILL_DISCOVERY_MAX_DURATION_MS,
	MILL_DISCOVERY_RESPONSE_RESERVE_MS,
	MILL_DISCOVERY_VERIFICATION_BATCH_COUNT,
	MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS,
	MILL_MDNS_DISCOVERY_TIMEOUT_MS,
	type DiscoveredMillDevice,
	type MillDiscoveryTimers,
} from "./millDiscoveryTypes";

const ioPackageConfig = JSON.parse(fs.readFileSync(path.join(__dirname, "../../io-package.json"), "utf8")) as {
	instanceObjects: Array<{
		_id: string;
		type: string;
		common: {
			name?: string | Record<string, string>;
			role: string;
			type: string;
			read: boolean;
			write: boolean;
			def: boolean;
			desc?: Record<string, string>;
		};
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

const EXPECTED_MAC = "aabbccddeeff";
const SUPPORTED_LANGUAGES = ["en", "de", "ru", "pt", "nl", "fr", "it", "es", "pl", "uk", "zh-cn"] as const;

describe("Admin discovery configuration", () => {
	it("uses a manual sendTo action and keeps discovery-only state out of the saved configuration", () => {
		assert.equal(adminConfig.items.discoverDevices.type, "sendTo");
		assert.equal(adminConfig.items.discoverDevices.command, "discoverMillDevices");
		assert.equal(adminConfig.items.discoverDevices.useNative, true);
		assert.equal(adminConfig.items.discoverDevices.timeout, MILL_DISCOVERY_ADMIN_TIMEOUT_MS);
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
		const discoveryName = discoveryState.common.name;
		const discoveryDescription = discoveryState.common.desc;
		assert.ok(discoveryName && typeof discoveryName !== "string");
		assert.ok(discoveryDescription);
		for (const language of SUPPORTED_LANGUAGES) {
			assert.ok(discoveryName[language].trim(), `Missing discovery state name for ${language}`);
			assert.ok(discoveryDescription[language].trim(), `Missing discovery state description for ${language}`);
		}
	});
});

describe("Mill discovery timeout budget", () => {
	it("covers the full candidate limit and keeps the Admin timeout in sync", () => {
		const expectedBatches = Math.ceil(MAX_MILL_DEVICES / MAX_DISCOVERY_VERIFICATIONS);
		const expectedProcessingTime =
			MILL_MDNS_DISCOVERY_TIMEOUT_MS + expectedBatches * MILL_DISCOVERY_VERIFICATION_TIMEOUT_MS;

		assert.equal(MILL_DISCOVERY_VERIFICATION_BATCH_COUNT, expectedBatches);
		assert.equal(MILL_DISCOVERY_MAX_DURATION_MS, expectedProcessingTime);
		assert.equal(MILL_DISCOVERY_RESPONSE_RESERVE_MS, 10_000);
		assert.equal(MILL_DISCOVERY_ADMIN_TIMEOUT_MS, expectedProcessingTime + MILL_DISCOVERY_RESPONSE_RESERVE_MS);
		assert.equal(adminConfig.items.discoverDevices.timeout, MILL_DISCOVERY_ADMIN_TIMEOUT_MS);
	});
});

describe("getMillDiscoveredHost", () => {
	it("keeps a non-default advertised API port in the configured host", () => {
		const candidate: DiscoveredMillDevice = {
			macAddress: EXPECTED_MAC,
			address: "192.168.10.2",
			port: 8080,
			name: "Panel Heater",
		};
		assert.equal(getMillDiscoveredHost(candidate), "192.168.10.2:8080");
	});
});
const testTimers: MillDiscoveryTimers<NodeJS.Timeout> = {
	schedule: (callback, delayMs) => nodeTimers.setTimeout(callback, delayMs),
	cancel: timer => nodeTimers.clearTimeout(timer),
};
const getConfiguredHostKeys = (hosts: readonly string[]): Set<string> =>
	new Set(hosts.map(host => normalizeHost(host, 80)));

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
			getConfiguredHostKeys(configured.map(device => device.host)),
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
			getConfiguredHostKeys(configured.map(device => device.host)),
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
			getConfiguredHostKeys(configured.map(device => device.host)),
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
		const firstHost = "192.168.10.2";
		const secondHost = "192.168.10.3";
		const configuredHosts = new Map([
			[normalizeHost(firstHost, 80), firstHost],
			[normalizeHost(secondHost, 80), secondHost],
		]);

		assert.deepEqual(
			mergePendingDiscoveryHosts(configuredHosts, ["192.168.10.2", "192.168.10.99"], ["192.168.10.3"]),
			[firstHost, secondHost],
		);
		assert.deepEqual(mergePendingDiscoveryHosts(configuredHosts, [], []), []);

		const explicitDefaultPortHost = "192.168.10.2:80";
		const explicitDefaultPortHosts = new Map([
			[normalizeHost(explicitDefaultPortHost, 80), explicitDefaultPortHost],
		]);
		assert.deepEqual(mergePendingDiscoveryHosts(explicitDefaultPortHosts, ["192.168.10.2"], []), [
			explicitDefaultPortHost,
		]);
	});
});
