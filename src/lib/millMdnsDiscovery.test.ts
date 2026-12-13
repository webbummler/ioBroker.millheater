import * as assert from "node:assert/strict";
import * as http from "node:http";
import {
	MillMdnsDiscovery,
	parseMillMdnsService,
	verifyMillApiDevice,
	type DiscoveredMillDevice,
} from "./millMdnsDiscovery";

const EXPECTED_MAC = "aabbccddeeff";

describe("parseMillMdnsService", () => {
	const validService = {
		type: "mill",
		protocol: "tcp",
		port: 80,
		addresses: ["fe80::1", "192.0.2.10"],
		txt: {
			id: "mill_panel_heater_AABBCCDDEEFF",
			name: "Panel Heater",
		},
	};

	it("parses a Mill service and normalizes its MAC address", () => {
		assert.deepEqual(parseMillMdnsService(validService), {
			macAddress: EXPECTED_MAC,
			address: "192.0.2.10",
			port: 80,
			name: "Panel Heater",
		} satisfies DiscoveredMillDevice);
	});

	it("rejects other service types and protocols", () => {
		assert.equal(parseMillMdnsService({ ...validService, type: "http" }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, protocol: "udp" }), undefined);
	});

	it("rejects malformed TXT identities, ports and missing IPv4 addresses", () => {
		assert.equal(
			parseMillMdnsService({ ...validService, txt: { id: "mill_panel_heater_invalid" } }),
			undefined,
		);
		assert.equal(parseMillMdnsService({ ...validService, port: 0 }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, port: 65536 }), undefined);
		assert.equal(parseMillMdnsService({ ...validService, addresses: ["fe80::1"] }), undefined);
		assert.equal(parseMillMdnsService(null), undefined);
	});
});

describe("MillMdnsDiscovery", () => {
	it("can be stopped before the search timeout and releases its resources", async () => {
		const discovery = new MillMdnsDiscovery();
		const result = discovery.scan(30_000);
		discovery.stop();
		assert.deepEqual(await result, []);
	});
});

describe("verifyMillApiDevice", () => {
	let server: http.Server | undefined;
	let host: string;

	const startServer = async (handler: (request: http.IncomingMessage, response: http.ServerResponse) => void) => {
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
		if (server?.listening) {
			await new Promise<void>((resolve, reject) =>
				server?.close(error => (error ? reject(error) : resolve())),
			);
		}
		server = undefined;
	};

	afterEach(async () => closeServer());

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

		assert.deepEqual(await verifyMillApiDevice(host, EXPECTED_MAC, 1_000), {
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

		await assert.rejects(verifyMillApiDevice(host, EXPECTED_MAC, 1_000), /does not match/);
	});

	it("rejects non-success HTTP responses and malformed API payloads", async () => {
		await startServer((_request, response) => {
			response.writeHead(503);
			response.end("unavailable");
		});
		await assert.rejects(verifyMillApiDevice(host, EXPECTED_MAC, 1_000), /HTTP 503/);

		await closeServer();
		await startServer((_request, response) => {
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end("{invalid");
		});
		await assert.rejects(verifyMillApiDevice(host, EXPECTED_MAC, 1_000), /JSON/);
	});

	it("rejects an already-aborted request and invalid addresses", async () => {
		const controller = new AbortController();
		controller.abort();

		await assert.rejects(verifyMillApiDevice("127.0.0.1:80", EXPECTED_MAC, 1_000, controller.signal), /cancelled/);
		await assert.rejects(verifyMillApiDevice("http://127.0.0.1", EXPECTED_MAC, 1_000), /Invalid/);
	});
});
