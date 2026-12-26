import * as path from "node:path";
import * as http from "node:http";
import * as assert from "node:assert/strict";
import ioPackageConfig from "../io-package.json";

import { tests } from "@iobroker/testing";

/**
 * Formats a date using the local date/time format expected by vacation mode.
 *
 * @param date Local date and time
 * @returns Formatted date/time string
 */
function formatLocalDateTime(date: Date): string {
	const pad = (value: number): string => String(value).padStart(2, "0");

	return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Converts a date into Unix timestamp minutes.
 *
 * @param date Date to convert
 * @returns Unix timestamp in minutes
 */
function toUnixTimestampMinutes(date: Date): number {
	return Math.floor(date.getTime() / 60000);
}

type IntegrationOptions = NonNullable<Parameters<typeof tests.integration>[1]>;
type AdditionalTests = NonNullable<IntegrationOptions["defineAdditionalTests"]>;
type AdditionalTestsContext = Parameters<AdditionalTests>[0];
type SuiteFunction = AdditionalTestsContext["suite"];
type SuiteCallback = Parameters<SuiteFunction>[1];
type HarnessGetter = Parameters<SuiteCallback>[0];
type RawHarness = ReturnType<HarnessGetter>;
type HarnessState = NonNullable<Awaited<ReturnType<RawHarness["states"]["getStateAsync"]>>>;

// States are read only after the tests have waited for their creation.
type TestHarness = RawHarness;

/** HTTP mock-server details retained for a failure-only integration report. */
interface MockServerDiagnostics {
	serverId: string;
	listening: boolean;
	openSocketCount: number;
	pendingRequests: string[];
	recentRequests: string[];
	recentEvents: string[];
}

/** Shared diagnostic context read by the Mocha reporter after a failed run. */
interface FailureDiagnostics {
	harness: Pick<TestHarness, "getLogs"> | undefined;
	mockServers: Array<() => MockServerDiagnostics>;
	pidValidationStep: string | undefined;
}

const failureDiagnostics: FailureDiagnostics = {
	harness: undefined,
	mockServers: [],
	pidValidationStep: undefined,
};

(
	globalThis as typeof globalThis & {
		__millheaterFailureDiagnostics?: FailureDiagnostics;
	}
).__millheaterFailureDiagnostics = failureDiagnostics;

const INSTANCE = "millheater.0";
const MAC_A = "00:11:22:33:44:55";
const MAC_B = "00:11:22:33:44:66";
const MAC_OLD = "AA:BB:CC:DD:EE:FF";

interface StatusResponseOptions {
	modelName?: string;
	customName?: string;
	version?: string;
	macAddress?: string;
	operationKey?: string;
	omitOperationKey?: boolean;
}

interface DeviceMockOptions extends StatusResponseOptions {
	/** API paths whose POST requests should return HTTP 500. */
	failPostPaths?: string[];
	/** API paths whose GET requests should return HTTP 500. */
	failGetPaths?: string[];
	setTemperature?: number;
	operationMode?: string;
	calibrationOffset?: number;
	heatingLevelPercentage?: number;
	limitedHeatingPower?: number;
	additionalMode?: number;
	controlStatusOverrides?: Record<string, unknown>;
	childLock?: boolean;
	cloudCommunication?: { value: boolean };
	commercialLock?: boolean;
	controllerType?: { value: string };
	nonRepeatableTimers?: {
		value: Array<{ name: string; timestamp: number }>;
	};
	openWindow?: {
		enabled?: boolean;
		dropTemperatureThreshold?: number;
		dropTimeRange?: number;
		increaseTemperatureThreshold?: number;
		increaseTimeRange?: number;
		maxTime?: number;
	};
	pidParameters?: {
		kp?: number;
		ki?: number;
		kd?: number;
		kdFilterN?: number;
		windupLimitPercentage?: number;
	};
	/** Mutable predictive heating type returned by the mock API. */
	predictiveHeatingType?: { value: string };
	presetTemperatures?: {
		comfort?: number;
		sleep?: number;
		away?: number;
	};
	statusDelayMs?: number;
	timezoneOffset?: number;
	vacationMode?: {
		startTimestamp: number;
		endTimestamp: number;
	};
	weeklyProgram?: { value: Array<{ name: string; timestamp: number }> };
}

interface TimingOptions {
	apiTimeout?: number;
	pollInterval1?: number;
	pollInterval2?: number;
}

interface DeviceConfiguration {
	userDefinedName: string;
	host: string;
	pollWhenOff: boolean;
}

interface SeedDeviceTreeOptions {
	name?: string;
	host?: string;
	ownerHost?: string;
	connected?: boolean;
	operationKey?: string;
	seedAllModelStates?: boolean;
	seedOilState?: boolean;
	retiredAt?: number;
}

interface TrackedRequest {
	method: string;
	path: string;
	body: unknown;
	rawBody: string;
}

interface MockResponse {
	statusCode?: number;
	body?: unknown;
	rawBody?: string;
	delayMs?: number;
	chunks?: Array<string | Buffer>;
	chunkIntervalMs?: number;
}

type RequestHandler = (request: TrackedRequest) => MockResponse | undefined;

interface RequestWaiter {
	method: string;
	path: string;
	afterRequestCount: number;
	resolve: (request: TrackedRequest) => void;
	timeout: ReturnType<typeof setTimeout>;
}

interface TrackedServer {
	server: http.Server;
	requests: TrackedRequest[];
	/**
	 * Returns connection and request lifecycle information for failure diagnostics.
	 *
	 * @returns A snapshot of recent mock-server activity
	 */
	getDiagnostics(): MockServerDiagnostics;
	waitForRequest(
		method: string,
		requestPath: string,
		afterRequestCount?: number,
		timeout?: number,
	): Promise<TrackedRequest>;
	countRequests(method: string, requestPath: string): number;
	assertNoRequestAfter(
		action: () => Promise<unknown>,
		method: string,
		requestPath: string,
		timeout?: number,
	): Promise<void>;
}

type ResponseMode =
	| "valid"
	| "split-utf8"
	| "invalid-json"
	| "empty"
	| "api-error"
	| "http-error"
	| "timeout"
	| "http-error-injection"
	| "oversized"
	| "slow-stream";

function getTestHarness(getHarness: HarnessGetter): TestHarness {
	const harness = getHarness();
	failureDiagnostics.harness = harness;
	return harness;
}

function deviceId(macAddress: string): string {
	return macAddress.replace(/[:-]/g, "").toLowerCase();
}

function deviceRoot(macAddress: string): string {
	return `${INSTANCE}.${deviceId(macAddress)}`;
}

function deviceState(macAddress: string, stateId: string): string {
	return `${deviceRoot(macAddress)}.${stateId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Waits until one ioBroker state fulfills a condition.
 *
 * @param harness ioBroker test harness
 * @param id State ID
 * @param predicate State predicate
 * @param timeout Maximum wait time in milliseconds
 * @returns Matching state
 */
async function waitForState(
	harness: TestHarness,
	id: string,
	predicate: (state: HarnessState) => boolean,
	timeout = 7000,
): Promise<HarnessState> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeout) {
		const state = await harness.states.getStateAsync(id);
		if (state !== null && state !== undefined && predicate(state)) {
			return state;
		}
		await new Promise(resolve => setTimeout(resolve, 50));
	}

	throw new Error(`Timeout waiting for state: ${id}`);
}

interface ExpectedAdapterLog {
	level: ioBroker.LogLevel;
	message: string;
}

const DEVICE_INITIALIZATION_TIMEOUT = 30_000;

/**
 * Waits for adapter log messages that mark the completion of startup work.
 *
 * The ioBroker test harness only waits for the instance's `alive` state.
 * The controller invokes the asynchronous `ready` callback but does not await
 * its returned promise. Device initialization therefore continues after
 * `startAdapterAndWait()` has resolved. The device's `isInitialized` flag is
 * private to the adapter process, so integration tests wait for the log message
 * emitted immediately after that flag is set and polling is started.
 *
 * @param harness ioBroker test harness
 * @param expectedLogs Log messages that must appear before the test continues
 * @param timeout Maximum wait time in milliseconds
 */
async function waitForAdapterLogs(
	harness: TestHarness,
	expectedLogs: ExpectedAdapterLog[],
	timeout = DEVICE_INITIALIZATION_TIMEOUT,
): Promise<void> {
	const pendingLogs = [...expectedLogs];
	const startedAt = Date.now();

	while (pendingLogs.length > 0 && Date.now() - startedAt < timeout) {
		for (let index = pendingLogs.length - 1; index >= 0; index--) {
			const expected = pendingLogs[index];
			if (harness.hasLog(expected.message, expected.level)) {
				pendingLogs.splice(index, 1);
			}
		}

		if (pendingLogs.length > 0) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
	}

	if (pendingLogs.length > 0) {
		throw new Error(
			`Timed out waiting for adapter log messages: ${pendingLogs.map(log => `${log.level}: ${log.message}`).join("; ")}.`,
		);
	}
}

const MAX_SKIPPED_POLL_CYCLES = 3;
const POLLING_CYCLE_TIMEOUT_MARGIN_MS = 2000;

/**
 * Waits for one or more scheduled GET requests and retries when a polling cycle skips the endpoint.
 *
 * A missing request within one polling interval is treated as a skipped cycle, typically because
 * another API request holds the device mutex. Up to three skipped cycles are tolerated.
 *
 * @param mock Tracked API mock server.
 * @param requestPath API endpoint path.
 * @param pollingIntervalSeconds Configured fast or slow polling interval in seconds.
 * @param requestCount Number of successful GET requests to wait for.
 * @param afterRequestCount Request index from which to start waiting.
 * @returns The matching requests in arrival order.
 */
async function waitForPollingRequests(
	mock: TrackedServer,
	requestPath: string,
	pollingIntervalSeconds: number,
	requestCount = 1,
	afterRequestCount = mock.requests.length,
): Promise<TrackedRequest[]> {
	const timeout = pollingIntervalSeconds * 1000 + POLLING_CYCLE_TIMEOUT_MARGIN_MS;
	const requests: TrackedRequest[] = [];
	let nextRequestCount = afterRequestCount;
	let skippedPollCycles = 0;

	while (requests.length < requestCount) {
		try {
			const request = await mock.waitForRequest("GET", requestPath, nextRequestCount, timeout);
			requests.push(request);
			nextRequestCount = mock.requests.indexOf(request) + 1;
		} catch (error) {
			if (!(error instanceof Error) || error.message !== `Timeout waiting for GET ${requestPath}.`) {
				throw error;
			}

			skippedPollCycles++;
			if (skippedPollCycles > MAX_SKIPPED_POLL_CYCLES) {
				throw new Error(
					`Polling did not issue GET ${requestPath} after ${MAX_SKIPPED_POLL_CYCLES} skipped polling cycles.`,
				);
			}
		}
	}

	return requests;
}

/**
 * Waits until all specified states exist.
 *
 * @param harness ioBroker test harness
 * @param ids State IDs
 * @param timeout Maximum wait time in milliseconds
 */
async function waitForStates(harness: TestHarness, ids: string[], timeout = 7000): Promise<void> {
	await Promise.all(ids.map(id => waitForState(harness, id, state => state !== null, timeout)));
}

/**
 * Starts an HTTP server on an available local port.
 *
 * @param server HTTP server
 * @returns Listening port
 */
function startTestServer(server: http.Server): Promise<number> {
	return new Promise<number>((resolve, reject): void => {
		function onError(error: Error): void {
			server.off("listening", onListening);
			reject(error);
		}
		function onListening(): void {
			server.off("error", onError);
			const address = server.address();
			if (!address || typeof address === "string") {
				reject(new Error("Could not determine the test server port."));
				return;
			}
			resolve(address.port);
		}
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, "127.0.0.1");
	});
}

function getServerPort(server: http.Server | undefined): number {
	const address = server?.address();
	if (!address || typeof address === "string") {
		throw new Error("The test server is not listening on a TCP port.");
	}
	return address.port;
}

/**
 * Returns the loopback host and port assigned to a running test server.
 *
 * @param server Local HTTP test server.
 * @returns Host and port used by the adapter configuration.
 */
function getTestServerHost(server: http.Server | undefined): string {
	return `127.0.0.1:${getServerPort(server)}`;
}

/**
 * Closes an HTTP server.
 *
 * @param server HTTP server
 */
async function closeTestServer(server: http.Server | undefined): Promise<void> {
	if (!server || !server.listening) {
		return;
	}
	await new Promise<void>(resolve => server.close(() => resolve()));
}

let nextMockServerId = 1;

/**
 * Creates a tracked HTTP mock server and records its connection lifecycle.
 *
 * @param handler Request handler
 * @returns Server and request inspection helpers
 */
function createTrackedServer(handler: RequestHandler): TrackedServer {
	const serverId = `mock-${nextMockServerId++}`;
	const requests: TrackedRequest[] = [];
	const waiters: RequestWaiter[] = [];
	const recentEvents: string[] = [];
	const recentRequests: string[] = [];
	const pendingRequests = new Map<number, string>();
	const openSockets = new Set<number>();
	const socketIds = new WeakMap<object, number>();
	let nextSocketId = 1;
	let nextRequestId = 1;

	const recordEvent = (message: string): void => {
		recentEvents.push(`${new Date().toISOString()} ${message}`);
		if (recentEvents.length > 80) {
			recentEvents.shift();
		}
	};

	const server = http.createServer((request, response) => {
		const socketId = socketIds.get(request.socket) ?? 0;
		const requestId = nextRequestId++;
		const requestLabel = [
			`request #${requestId}`,
			`on socket #${socketId}`,
			request.method || "?",
			request.url || "/",
		].join(" ");
		pendingRequests.set(requestId, requestLabel);
		recordEvent(`received ${requestLabel}`);

		request.on("aborted", () => recordEvent(`request aborted: ${requestLabel}`));
		request.on("error", error => recordEvent(`request error: ${requestLabel}: ${error.message}`));
		request.on("close", () => {
			if (!request.complete) {
				recordEvent(`request closed before body completed: ${requestLabel}`);
			}
		});

		response.on("finish", () => {
			recordEvent(`response finished: ${requestLabel}, HTTP ${response.statusCode}`);
			pendingRequests.delete(requestId);
		});
		response.on("close", () => {
			if (!response.writableFinished) {
				recordEvent(`response closed before finish: ${requestLabel}, HTTP ${response.statusCode}`);
			}
			pendingRequests.delete(requestId);
		});
		response.on("error", error => recordEvent(`response error: ${requestLabel}: ${error.message}`));

		let rawBody = "";
		request.on("data", chunk => {
			rawBody += chunk.toString();
		});
		request.on("end", () => {
			recordEvent(`request body completed: ${requestLabel}, ${Buffer.byteLength(rawBody)} byte(s)`);

			let body: unknown;
			if (rawBody.trim()) {
				try {
					body = JSON.parse(rawBody) as unknown;
				} catch {
					body = rawBody;
				}
			}

			const record: TrackedRequest = {
				method: request.method || "",
				path: request.url || "",
				body,
				rawBody,
			};
			const requestIndex = requests.push(record) - 1;
			recentRequests.push(`${requestLabel}, body complete`);
			if (recentRequests.length > 20) {
				recentRequests.shift();
			}

			for (let index = waiters.length - 1; index >= 0; index--) {
				const waiter = waiters[index];
				if (
					requestIndex >= waiter.afterRequestCount &&
					record.method === waiter.method &&
					record.path === waiter.path
				) {
					clearTimeout(waiter.timeout);
					waiters.splice(index, 1);
					waiter.resolve(record);
					break;
				}
			}

			const result = handler(record) || {};
			recordEvent(`handler completed: ${requestLabel}, planned HTTP ${result.statusCode ?? 200}`);
			const sendResponse = (): void => {
				if (response.destroyed) {
					recordEvent(`response skipped because connection was destroyed: ${requestLabel}`);
					return;
				}
				response.statusCode = result.statusCode ?? 200;
				response.setHeader("Content-Type", "application/json");
				recordEvent(`response started: ${requestLabel}, HTTP ${response.statusCode}`);
				if (result.chunks !== undefined) {
					const chunks = result.chunks;
					let chunkIndex = 0;

					const sendNextChunk = (): void => {
						if (response.destroyed) {
							recordEvent(`chunked response interrupted: ${requestLabel}`);
							return;
						}

						if (chunkIndex >= chunks.length) {
							response.end();
							return;
						}

						response.write(chunks[chunkIndex++]);
						setTimeout(sendNextChunk, result.chunkIntervalMs ?? 250);
					};

					sendNextChunk();
					return;
				}
				if (result.rawBody !== undefined) {
					response.end(result.rawBody);
				} else if (result.body === undefined) {
					response.end();
				} else {
					response.end(JSON.stringify(result.body));
				}
			};

			if (result.delayMs !== undefined) {
				recordEvent(`response delayed by ${result.delayMs} ms: ${requestLabel}`);
				setTimeout(sendResponse, result.delayMs);
			} else {
				sendResponse();
			}
		});
	});

	server.on("connection", socket => {
		const socketId = nextSocketId++;
		socketIds.set(socket, socketId);
		openSockets.add(socketId);
		recordEvent(`socket #${socketId} connected`);
		socket.on("close", hadError => {
			openSockets.delete(socketId);
			recordEvent(`socket #${socketId} closed (hadError=${hadError})`);
		});
		socket.on("error", error => recordEvent(`socket #${socketId} error: ${error.message}`));
	});
	server.on("listening", () => recordEvent("server listening"));
	server.on("close", () => recordEvent("server closed"));

	const trackedServer: TrackedServer = {
		server,
		requests,
		getDiagnostics() {
			return {
				serverId,
				listening: server.listening,
				openSocketCount: openSockets.size,
				pendingRequests: [...pendingRequests.values()],
				recentRequests: recentRequests.slice(-20),
				recentEvents: recentEvents.slice(-80),
			};
		},
		waitForRequest(method, requestPath, afterRequestCount = requests.length, timeout = 7000) {
			const existing = requests
				.slice(afterRequestCount)
				.find(request => request.method === method && request.path === requestPath);
			if (existing) {
				return Promise.resolve(existing);
			}

			return new Promise((resolve, reject) => {
				const waiter: RequestWaiter = {
					method,
					path: requestPath,
					afterRequestCount,
					resolve,
					timeout: setTimeout(() => {
						const index = waiters.indexOf(waiter);
						if (index !== -1) {
							waiters.splice(index, 1);
						}
						reject(new Error(`Timeout waiting for ${method} ${requestPath}.`));
					}, timeout),
				};
				waiters.push(waiter);
			});
		},
		countRequests(method, requestPath) {
			return requests.filter(request => request.method === method && request.path === requestPath).length;
		},
		async assertNoRequestAfter(action, method, requestPath, timeout = 250) {
			const requestCount = requests.length;
			await action();
			await new Promise(resolve => setTimeout(resolve, timeout));
			const unexpected = requests
				.slice(requestCount)
				.find(request => request.method === method && request.path === requestPath);
			assert.strictEqual(unexpected, undefined, `Unexpected request ${method} ${requestPath}.`);
		},
	};

	failureDiagnostics.mockServers.push(() => trackedServer.getDiagnostics());
	if (failureDiagnostics.mockServers.length > 6) {
		failureDiagnostics.mockServers.shift();
	}

	return trackedServer;
}

/**
 * Configures one adapter instance with one or more devices.
 *
 * @param harness ioBroker test harness
 * @param devices Device configurations
 * @param options Timing configuration
 */
async function configureHarness(
	harness: TestHarness,
	devices: DeviceConfiguration[],
	options: TimingOptions = {},
): Promise<void> {
	await harness.changeAdapterConfig("millheater", {
		native: {
			devices,
			apiTimeout: options.apiTimeout ?? 3,
			// Keep background polling out of suites that do not explicitly test it.
			pollInterval1: options.pollInterval1 ?? 30,
			pollInterval2: options.pollInterval2 ?? 120,
		},
	});
}

/**
 * Creates one configured device entry.
 *
 * @param name Configured display name
 * @param port Test server port
 * @param pollWhenOff Polling option
 * @returns Device configuration
 */
function deviceConfig(name: string, port: number, pollWhenOff = true): DeviceConfiguration {
	return {
		userDefinedName: name,
		host: `127.0.0.1:${port}`,
		pollWhenOff,
	};
}

function createStatusResponse(options: StatusResponseOptions = {}): MockResponse {
	const body: Record<string, unknown> = {
		status: "ok",
		name: options.modelName ?? "generic",
		custom_name: options.customName ?? "Test Heater",
		version: options.version ?? "1.2.3",
		mac_address: options.macAddress ?? MAC_A,
	};
	if (options.omitOperationKey !== true) {
		body.operation_key = options.operationKey ?? "test-operation";
	}
	return { body };
}

function createControlStatusResponse(overrides: Record<string, unknown> = {}): MockResponse {
	return {
		body: {
			status: "ok",
			ambient_temperature: 21.5,
			connected_to_cloud: true,
			control_signal: 50,
			current_power: 750,
			lock_active: "No lock",
			open_window_active_now: "Disabled not active now",
			operation_mode: "Control individually",
			raw_ambient_temperature: 21.3,
			set_temperature: 22,
			switched_on: true,
			...overrides,
		},
	};
}

function createCalibrationResponse(value: number): MockResponse {
	return { body: { status: "ok", value } };
}

/**
 * Creates a stateful Mill API mock for a specific heater model.
 *
 * @param options Device and initial API values
 * @returns Tracked HTTP server
 */
function createDeviceMock(options: DeviceMockOptions = {}): TrackedServer {
	let setTemperature = options.setTemperature ?? 22;
	let operationMode = options.operationMode ?? "Control individually";
	let calibrationOffset = options.calibrationOffset ?? 2;
	let heatingLevelPercentage = options.heatingLevelPercentage ?? 40;
	let limitedHeatingPower = options.limitedHeatingPower ?? 100;
	let additionalMode = options.additionalMode ?? 3;
	let childLock = options.childLock ?? false;
	let commercialLock = options.commercialLock ?? false;
	let customName = options.customName ?? "Test Heater";
	let timezoneOffset = options.timezoneOffset ?? 60;

	const cloudCommunication = options.cloudCommunication ?? { value: true };
	const controllerType = options.controllerType ?? { value: "pid" };
	const nonRepeatableTimers = options.nonRepeatableTimers ?? { value: [] };

	const openWindowSettings = {
		enabled: options.openWindow?.enabled ?? true,
		drop_temperature_threshold: options.openWindow?.dropTemperatureThreshold ?? 5,
		drop_time_range: options.openWindow?.dropTimeRange ?? 900,
		increase_temperature_threshold: options.openWindow?.increaseTemperatureThreshold ?? 3,
		increase_time_range: options.openWindow?.increaseTimeRange ?? 900,
		max_time: options.openWindow?.maxTime ?? 3600,
	};

	const pidParameters = {
		kp: options.pidParameters?.kp ?? 70,
		ki: options.pidParameters?.ki ?? 0.02,
		kd: options.pidParameters?.kd ?? 4500,
		kd_filter_N: options.pidParameters?.kdFilterN ?? 60,
		windup_limit_percentage: options.pidParameters?.windupLimitPercentage ?? 95,
	};

	const predictiveHeatingType = options.predictiveHeatingType ?? { value: "Off" };

	const presetTemperatures = {
		comfort: options.presetTemperatures?.comfort ?? 22,
		sleep: options.presetTemperatures?.sleep ?? 18,
		away: options.presetTemperatures?.away ?? 15,
	};

	const vacationMode = options.vacationMode ?? {
		startTimestamp: 0,
		endTimestamp: 0,
	};

	const weeklyProgram = options.weeklyProgram ?? {
		value: [
			{ name: "Comfort", timestamp: 390 },
			{ name: "Away", timestamp: 480 },
		],
	};

	return createTrackedServer(request => {
		const body = isRecord(request.body) ? request.body : {};
		if (request.method === "POST" && options.failPostPaths?.includes(request.path)) {
			return { statusCode: 500, body: { status: "error" } };
		}
		if (request.method === "GET" && options.failGetPaths?.includes(request.path)) {
			return { statusCode: 500, body: { status: "error" } };
		}
		switch (request.path) {
			case "/status": {
				const response = createStatusResponse({ ...options, customName });
				return options.statusDelayMs !== undefined ? { ...response, delayMs: options.statusDelayMs } : response;
			}
			case "/controller-type":
				if (request.method === "POST" && typeof body.regulator_type === "string") {
					controllerType.value = body.regulator_type;
					return { body: { status: "ok" } };
				}
				return {
					body: {
						status: "ok",
						regulator_type: controllerType.value,
					},
				};
			case "/control-status":
				return createControlStatusResponse({
					set_temperature: setTemperature,
					operation_mode: operationMode,
					...(options.controlStatusOverrides || {}),
				});
			case "/non-repeatable-timers":
				if (request.method === "POST") {
					if (!Array.isArray(body.non_repeatable_timers)) {
						return { statusCode: 400, body: { status: "error" } };
					}

					const updatedTimers: Array<{ name: string; timestamp: number }> = [];

					for (const entry of body.non_repeatable_timers) {
						if (
							!isRecord(entry) ||
							typeof entry.value_type !== "string" ||
							typeof entry.time !== "number" ||
							!Number.isSafeInteger(entry.time)
						) {
							return { statusCode: 400, body: { status: "error" } };
						}

						updatedTimers.push({
							name: entry.value_type,
							timestamp: entry.time,
						});
					}

					nonRepeatableTimers.value = updatedTimers;
					return { body: { status: "ok" } };
				}

				return {
					body: {
						status: "ok",
						active: operationMode === "Independent device",
						non_repeatable_timers: nonRepeatableTimers.value,
					},
				};
			case "/temperature-calibration-offset":
				if (request.method === "POST" && typeof body.value === "number") {
					calibrationOffset = body.value;
					return { body: { status: "ok" } };
				}
				return createCalibrationResponse(calibrationOffset);
			case "/set-temperature":
				if (request.method === "GET") {
					switch (body.type) {
						case "Normal":
							return { body: { status: "ok", value: setTemperature } };
						case "Comfort":
							return { body: { status: "ok", value: presetTemperatures.comfort } };
						case "Sleep":
							return { body: { status: "ok", value: presetTemperatures.sleep } };
						case "Away":
							return { body: { status: "ok", value: presetTemperatures.away } };
						default:
							return { statusCode: 400, body: { status: "error" } };
					}
				}

				if (request.method === "POST" && typeof body.value === "number") {
					switch (body.type) {
						case "Normal":
							setTemperature = body.value;
							break;
						case "Comfort":
							presetTemperatures.comfort = body.value;
							break;
						case "Sleep":
							presetTemperatures.sleep = body.value;
							break;
						case "Away":
							presetTemperatures.away = body.value;
							break;
					}
				}

				return { body: { status: "ok" } };
			case "/operation-mode":
				if (request.method === "POST" && typeof body.mode === "string") {
					operationMode = body.mode;
				}
				return { body: { status: "ok" } };
			case "/oil-heater-power":
				if (request.method === "POST" && typeof body.heating_level_percentage === "number") {
					heatingLevelPercentage = body.heating_level_percentage;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", value: heatingLevelPercentage } };
			case "/limited-heating-power":
				if (request.method === "POST" && typeof body.limited_heating_power === "number") {
					limitedHeatingPower = body.limited_heating_power;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", limited_heating_power: limitedHeatingPower } };
			case "/additional-socket-mode":
				if (request.method === "POST" && typeof body.additional_mode === "number") {
					additionalMode = body.additional_mode;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", additional_mode: additionalMode } };
			case "/child-lock":
				if (request.method === "POST" && typeof body.value === "boolean") {
					childLock = body.value;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", value: childLock } };
			case "/cloud-communication":
				if (request.method === "POST" && typeof body.value === "boolean") {
					cloudCommunication.value = body.value;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", value: cloudCommunication.value } };
			case "/commercial-lock":
				if (request.method === "POST" && typeof body.value === "boolean") {
					commercialLock = body.value;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", value: commercialLock } };
			case "/open-window":
				if (request.method === "POST") {
					if (typeof body.enabled === "boolean") {
						openWindowSettings.enabled = body.enabled;
					}
					if (typeof body.drop_temperature_threshold === "number") {
						openWindowSettings.drop_temperature_threshold = body.drop_temperature_threshold;
					}
					if (typeof body.drop_time_range === "number") {
						openWindowSettings.drop_time_range = body.drop_time_range;
					}
					if (typeof body.increase_temperature_threshold === "number") {
						openWindowSettings.increase_temperature_threshold = body.increase_temperature_threshold;
					}
					if (typeof body.increase_time_range === "number") {
						openWindowSettings.increase_time_range = body.increase_time_range;
					}
					if (typeof body.max_time === "number") {
						openWindowSettings.max_time = body.max_time;
					}

					return { body: { status: "ok" } };
				}

				return {
					body: {
						status: "ok",
						...openWindowSettings,
					},
				};
			case "/pid-parameters":
				if (request.method === "POST") {
					if (typeof body.kp === "number") {
						pidParameters.kp = body.kp;
					}
					if (typeof body.ki === "number") {
						pidParameters.ki = body.ki;
					}
					if (typeof body.kd === "number") {
						pidParameters.kd = body.kd;
					}
					if (typeof body.kd_filter_N === "number") {
						pidParameters.kd_filter_N = body.kd_filter_N;
					}
					if (typeof body.windup_limit_percentage === "number") {
						pidParameters.windup_limit_percentage = body.windup_limit_percentage;
					}

					return { body: { status: "ok" } };
				}

				return {
					body: {
						status: "ok",
						...pidParameters,
					},
				};

			case "/predictive-heating-type":
				if (request.method === "POST" && typeof body.predictive_heating_type === "string") {
					predictiveHeatingType.value = body.predictive_heating_type;
					return { body: { status: "ok" } };
				}
				return {
					body: {
						status: "ok",
						predictive_heating_type: predictiveHeatingType.value,
					},
				};
			case "/reboot":
				return request.method === "POST" ? { delayMs: 100 } : { statusCode: 405 };
			case "/set-custom-name":
				if (request.method === "POST" && typeof body.device_name === "string") {
					customName = body.device_name;
				}
				return { body: { status: "ok" } };
			case "/timezone-offset":
				if (request.method === "POST" && typeof body.timezone_offset === "number") {
					timezoneOffset = body.timezone_offset;
					return { body: { status: "ok" } };
				}
				return { body: { status: "ok", timezone_offset: timezoneOffset } };
			case "/vacation-mode":
				if (request.method === "POST") {
					if (typeof body.start_timestamp === "number" && typeof body.end_timestamp === "number") {
						vacationMode.startTimestamp = body.start_timestamp;
						vacationMode.endTimestamp = body.end_timestamp;
					}

					return { body: { status: "ok" } };
				}
				return {
					body: {
						status: "ok",
						start_timestamp: vacationMode.startTimestamp,
						end_timestamp: vacationMode.endTimestamp,
					},
				};
			case "/weekly-program":
				if (request.method === "POST" && Array.isArray(body.timers)) {
					weeklyProgram.value = body.timers as Array<{ name: string; timestamp: number }>;
					return { body: { status: "ok" } };
				}
				return {
					body: {
						status: "ok",
						active: operationMode === "Weekly program",
						timers: weeklyProgram.value,
					},
				};
			default:
				return { statusCode: 404, body: { status: "error" } };
		}
	});
}

function logSuiteStart(name: string): void {
	console.log(`\n========== SUITE: ${name} ==========`);
}

function logTestStart(name: string): void {
	console.log(`---------- TEST: ${name} ----------`);
}

/**
 * Seeds a persistent MAC-based device tree before adapter startup.
 * This is used to verify that old trees and their values are retained.
 *
 * @param harness ioBroker test harness
 * @param macAddress Device MAC
 * @param options Existing object and state values
 */
async function seedDeviceTree(
	harness: TestHarness,
	macAddress: string,
	options: SeedDeviceTreeOptions = {},
): Promise<void> {
	const root = deviceRoot(macAddress);
	await harness.objects.setObjectAsync(root, {
		type: "device",
		common: { name: options.name ?? "Previously configured heater" },
		native: {
			host: options.host ?? "previous-device.test",
			...(options.ownerHost ? { ownerHost: options.ownerHost } : {}),
			...(typeof options.retiredAt === "number" ? { retiredAt: options.retiredAt } : {}),
		},
	});
	await harness.objects.setObjectAsync(`${root}.info`, {
		type: "channel",
		common: { name: "Information" },
		native: {},
	});
	await harness.objects.setObjectAsync(`${root}.info.connection`, {
		type: "state",
		common: {
			name: "Connection",
			type: "boolean",
			role: "indicator.reachable",
			read: true,
			write: false,
		},
		native: {},
	});
	await harness.states.setStateAsync(`${root}.info.connection`, {
		val: options.connected ?? true,
		ack: true,
	});

	await harness.objects.setObjectAsync(`${root}.status`, {
		type: "channel",
		common: { name: "Status" },
		native: {},
	});
	await harness.objects.setObjectAsync(`${root}.status.operation_key`, {
		type: "state",
		common: {
			name: "Operation key",
			type: "string",
			role: "text",
			read: true,
			write: false,
		},
		native: {},
	});
	await harness.states.setStateAsync(`${root}.status.operation_key`, {
		val: options.operationKey ?? "historical-operation",
		ack: true,
	});

	const modelSpecificValues = options.seedAllModelStates
		? {
				heating_level_percentage: 60,
				limited_heating_power: 80,
				additional_mode: 3,
			}
		: options.seedOilState
			? { heating_level_percentage: 60 }
			: {};
	if (Object.keys(modelSpecificValues).length > 0) {
		await harness.objects.setObjectAsync(`${root}.settings`, {
			type: "channel",
			common: { name: "Settings" },
			native: {},
		});
		for (const [id, value] of Object.entries(modelSpecificValues)) {
			await harness.objects.setObjectAsync(`${root}.settings.${id}`, {
				type: "state",
				common: {
					name: id,
					type: "number",
					role: "value",
					read: true,
					write: true,
				},
				native: {},
			});
			await harness.states.setStateAsync(`${root}.settings.${id}`, { val: value, ack: true });
		}
	}
}

// The integration bootstrap starts with the default empty device list.
// The adapter must remain available so the first Mill device can be discovered in Admin.
tests.integration(path.join(__dirname, ".."), {
	defineAdditionalTests: ({ suite }) => {
		suite("01 - Empty configuration and discovery status", getHarness => {
			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				const harness = getTestHarness(getHarness);
				await configureHarness(harness, []);
				// These standard objects must also be recreated for older or incomplete installations.
				for (const id of [
					`${INSTANCE}.info.discoveryRunning`,
					`${INSTANCE}.info.connection`,
					`${INSTANCE}.info`,
				]) {
					if (await harness.objects.getObjectAsync(id)) {
						await harness.objects.delObjectAsync(id);
					}
				}
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{
						level: "info",
						message:
							"No Mill devices configured yet. Add one in the Admin instance settings or search for devices.",
					},
					{ level: "info", message: "0 Mill device(s) configured." },
				]);
				await waitForState(harness, `${INSTANCE}.info.connection`, state => state.val === false);
				await waitForState(harness, `${INSTANCE}.info.discoveryRunning`, state => state.val === false);
			});

			it("keeps the adapter running without configured devices", async () => {
				const harness = getTestHarness(getHarness);
				const infoObject = await harness.objects.getObjectAsync(`${INSTANCE}.info`);
				assert.ok(infoObject);
				assert.strictEqual(infoObject.type, "channel");
				const expectedInfoObject = ioPackageConfig.instanceObjects.find(object => object._id === "info");
				assert.ok(expectedInfoObject);
				assert.deepStrictEqual(infoObject.common, expectedInfoObject.common);

				const connectionObject = await harness.objects.getObjectAsync(`${INSTANCE}.info.connection`);
				assert.ok(connectionObject);
				const expectedConnectionObject = ioPackageConfig.instanceObjects.find(
					object => object._id === "info.connection",
				);
				assert.ok(expectedConnectionObject);
				assert.deepStrictEqual(connectionObject.common, expectedConnectionObject.common);

				const discoveryObject = await harness.objects.getObjectAsync(`${INSTANCE}.info.discoveryRunning`);
				assert.ok(discoveryObject);
				const expectedDiscoveryObject = ioPackageConfig.instanceObjects.find(
					object => object._id === "info.discoveryRunning",
				);
				assert.ok(expectedDiscoveryObject);
				assert.deepStrictEqual(discoveryObject.common, expectedDiscoveryObject.common);
				assert.strictEqual((await harness.states.getStateAsync(`${INSTANCE}.info.connection`))?.val, false);
				assert.strictEqual(
					(await harness.states.getStateAsync(`${INSTANCE}.info.discoveryRunning`))?.val,
					false,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync("system.adapter.millheater.0.alive"))?.val,
					true,
				);
			});
		});

		suite("01a - Discovery message handling and shutdown", getHarness => {
			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				const harness = getTestHarness(getHarness);
				await configureHarness(harness, []);
				await harness.enableSendTo();
				await harness.startAdapterAndWait();
				await waitForState(harness, `${INSTANCE}.info.discoveryRunning`, state => state.val === false);
			});

			it("rejects malformed discovery requests without changing the running state", async () => {
				const harness = getTestHarness(getHarness);
				const response = await new Promise<unknown>(resolve => {
					harness.sendTo(INSTANCE, "discoverMillDevices", { devices: "invalid" }, answer => resolve(answer));
				});

				assert.deepEqual(response, { error: "invalidDiscoveryRequest" });
				assert.strictEqual(
					(await harness.states.getStateAsync(`${INSTANCE}.info.discoveryRunning`))?.val,
					false,
				);
			});

			it("rejects a request when the Admin draft already contains the device limit", async () => {
				const harness = getTestHarness(getHarness);
				const response = await new Promise<unknown>(resolve => {
					harness.sendTo(
						INSTANCE,
						"discoverMillDevices",
						{ devices: Array.from({ length: 84 }, () => ({})) },
						answer => resolve(answer),
					);
				});

				assert.deepEqual(response, { result: "deviceLimitReached" });
				assert.strictEqual(
					(await harness.states.getStateAsync(`${INSTANCE}.info.discoveryRunning`))?.val,
					false,
				);
			});

			it("waits for an active search to cancel on shutdown", async function (this: Mocha.Context) {
				this.timeout(20000);
				const harness = getTestHarness(getHarness);
				const acceptedResponse = new Promise<unknown>(resolve => {
					harness.sendTo(INSTANCE, "discoverMillDevices", { devices: [] }, answer => resolve(answer));
				});

				await waitForState(harness, `${INSTANCE}.info.discoveryRunning`, state => state.val === true);

				const stopAdapter = harness.stopAdapter();
				assert.ok(stopAdapter, "The test adapter should still be running.");
				await stopAdapter;

				assert.deepEqual(await acceptedResponse, { error: "discoveryCancelled" });
				assert.strictEqual(
					(await harness.states.getStateAsync(`${INSTANCE}.info.discoveryRunning`))?.val,
					false,
				);
			});
		});

		suite("01b - Existing object metadata migration", getHarness => {
			let powerStateId: string;
			let humidityStateId: string;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				const harness = getTestHarness(getHarness);

				await seedDeviceTree(harness, MAC_OLD, {
					host: "previous-unconfigured-heater.test",
					connected: true,
					operationKey: "keep-existing-operation",
				});
				await seedDeviceTree(harness, MAC_B, {
					host: "second-previous-unconfigured-heater.test",
					connected: true,
					operationKey: "keep-second-operation",
				});

				const rootId = deviceRoot(MAC_OLD);
				const consumptionChannel = `${rootId}.consumption`;
				await harness.objects.setObjectAsync(consumptionChannel, {
					type: "channel",
					common: { name: "Consumption" },
					native: {},
				});
				powerStateId = `${consumptionChannel}.power`;
				await harness.objects.setObjectAsync(powerStateId, {
					type: "state",
					common: {
						name: "Old power name",
						desc: "Outdated description",
						type: "number",
						role: "value",
						read: true,
						write: true,
						unit: "kW",
						custom: { retained: { enabled: true } },
					},
					native: { retained: "metadata" },
				});
				await harness.states.setStateAsync(powerStateId, { val: 425.5, ack: true });

				const controlStatusChannel = `${rootId}.control-status`;
				await harness.objects.setObjectAsync(controlStatusChannel, {
					type: "channel",
					common: { name: "Control status" },
					native: {},
				});
				humidityStateId = `${controlStatusChannel}.humidity`;
				await harness.objects.setObjectAsync(humidityStateId, {
					type: "state",
					common: {
						name: "Old humidity",
						type: "number",
						role: "value",
						read: true,
						write: false,
						unit: "°C",
						min: 10,
						max: 20,
					},
					native: {},
				});
				await harness.states.setStateAsync(humidityStateId, { val: 58.2, ack: true });

				const operationModeStateId = `${controlStatusChannel}.operation_mode`;
				await harness.objects.setObjectAsync(operationModeStateId, {
					type: "state",
					common: {
						name: "Old operation mode",
						type: "string",
						role: "state",
						read: true,
						write: true,
						states: {
							Off: "Off",
							"Weekly program": "Weekly program",
							"Independent device": "Independent device",
							"Control individually": "Control individually",
							"Legacy mode": "Legacy mode",
						},
					},
					native: {},
				});
				await harness.states.setStateAsync(operationModeStateId, { val: "Off", ack: true });

				const secondPidChannel = `${deviceRoot(MAC_B)}.settings.pid_parameters`;
				await harness.objects.setObjectAsync(`${deviceRoot(MAC_B)}.settings`, {
					type: "channel",
					common: { name: "Settings" },
					native: {},
				});
				await harness.objects.setObjectAsync(secondPidChannel, {
					type: "channel",
					common: { name: "PID parameters" },
					native: {},
				});
				await harness.objects.setObjectAsync(`${secondPidChannel}.ki`, {
					type: "state",
					common: {
						name: "Integral gain",
						type: "number",
						role: "value",
						read: true,
						write: true,
					},
					native: {},
				});
				await harness.states.setStateAsync(`${secondPidChannel}.ki`, { val: 3.5, ack: true });

				const root = await harness.objects.getObjectAsync(rootId);
				assert.ok(root);
				await harness.objects.setObjectAsync(rootId, {
					...root,
					common: {
						...root.common,
						statusStates: {
							onlineId: "info.connection",
							offlineId: "legacy.unreachable",
							customStatus: "keep-this-entry",
						},
					},
				});

				const settingsChannel = `${rootId}.settings`;
				const pidChannel = `${settingsChannel}.pid_parameters`;
				await harness.objects.setObjectAsync(settingsChannel, {
					type: "channel",
					common: { name: "Settings" },
					native: {},
				});
				await harness.objects.setObjectAsync(pidChannel, {
					type: "channel",
					common: { name: "PID parameters" },
					native: {},
				});
				const pidStateId = `${pidChannel}.kp`;
				await harness.objects.setObjectAsync(pidStateId, {
					type: "state",
					common: {
						name: "Proportional gain",
						type: "number",
						role: "value",
						read: true,
						write: true,
					},
					native: {},
				});
				await harness.states.setStateAsync(pidStateId, { val: 2.5, ack: true });

				await configureHarness(harness, []);
				await harness.startAdapterAndWait();
				await waitForState(harness, deviceState(MAC_OLD, "info.connection"), state => state.val === false);
			});

			it("migrates only outdated metadata and preserves existing values and custom status entries", async () => {
				const harness = getTestHarness(getHarness);
				const root = await harness.objects.getObjectAsync(deviceRoot(MAC_OLD));
				assert.ok(root);
				assert.deepStrictEqual(root.common.statusStates, {
					offlineId: "info.unreachable",
					customStatus: "keep-this-entry",
				});

				const pidStateId = deviceState(MAC_OLD, "settings.pid_parameters.kp");
				const pidObject = await harness.objects.getObjectAsync(pidStateId);
				assert.ok(pidObject);
				assert.strictEqual(pidObject.common.role, "level.setting");
				assert.strictEqual(pidObject.common.write, true);

				const pidState = await harness.states.getStateAsync(pidStateId);
				assert.strictEqual(pidState?.val, 2.5);
				assert.strictEqual(pidState?.ack, true);

				const powerObject = await harness.objects.getObjectAsync(powerStateId);
				assert.ok(powerObject);
				assert.strictEqual((powerObject.common.name as { en: string }).en, "Effective power");
				assert.match((powerObject.common.desc as { en: string }).en, /external positive power value/);
				assert.strictEqual(powerObject.common.role, "value.power");
				assert.strictEqual(powerObject.common.write, false);
				assert.strictEqual(powerObject.common.unit, "W");
				assert.deepStrictEqual(powerObject.common.custom, { retained: { enabled: true } });
				assert.deepStrictEqual(powerObject.native, { retained: "metadata" });
				const powerState = await harness.states.getStateAsync(powerStateId);
				assert.strictEqual(powerState?.val, 425.5);
				assert.strictEqual(powerState?.ack, true);

				const humidityObject = await harness.objects.getObjectAsync(humidityStateId);
				assert.ok(humidityObject);
				assert.strictEqual(humidityObject.common.role, "value.humidity");
				assert.strictEqual(humidityObject.common.unit, "%");
				assert.strictEqual(humidityObject.common.min, 0);
				assert.strictEqual(humidityObject.common.max, 100);
				const humidityState = await harness.states.getStateAsync(humidityStateId);
				assert.strictEqual(humidityState?.val, 58.2);
				assert.strictEqual(humidityState?.ack, true);

				const operationModeObject = await harness.objects.getObjectAsync(
					deviceState(MAC_OLD, "control-status.operation_mode"),
				);
				assert.ok(operationModeObject);
				assert.deepStrictEqual(operationModeObject.common.states, {
					Off: "Off",
					"Weekly program": "Weekly program",
					"Independent device": "Independent device",
					"Control individually": "Control individually",
				});
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "control-status.operation_mode")))?.val,
					"Off",
				);

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "status.operation_key")))?.val,
					"keep-existing-operation",
				);

				const secondPidObject = await harness.objects.getObjectAsync(
					deviceState(MAC_B, "settings.pid_parameters.ki"),
				);
				assert.ok(secondPidObject);
				assert.strictEqual(secondPidObject.common.role, "level.setting");
				assert.strictEqual(secondPidObject.common.write, true);
				const secondPidState = await harness.states.getStateAsync(
					deviceState(MAC_B, "settings.pid_parameters.ki"),
				);
				assert.strictEqual(secondPidState?.val, 3.5);
				assert.strictEqual(secondPidState?.ack, true);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "status.operation_key")))?.val,
					"keep-second-operation",
				);
			});
		});

		suite("02 - Multiple devices and independent data", getHarness => {
			let serverA: http.Server | undefined;
			let serverB: http.Server | undefined;
			let mockA: TrackedServer;
			let mockB: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("02 - Multiple devices and independent data");
				const harness = getTestHarness(getHarness);
				mockA = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					customName: "Living room",
					controlStatusOverrides: { current_power: 410, ambient_temperature: 20.1 },
				});
				mockB = createDeviceMock({
					macAddress: MAC_B,
					modelName: "Mill Panel Heater",
					customName: "Bedroom",
					limitedHeatingPower: 80,
					controlStatusOverrides: { current_power: 820, ambient_temperature: 19.4 },
				});
				serverA = mockA.server;
				serverB = mockB.server;
				const [portA, portB] = await Promise.all([startTestServer(serverA), startTestServer(serverB)]);
				await configureHarness(harness, [deviceConfig("Living room", portA), deviceConfig("Bedroom", portB)]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					{ level: "info", message: `(${deviceId(MAC_B)}) initialized at ` },
				]);
				await waitForStates(harness, [
					deviceState(MAC_A, "status.name"),
					deviceState(MAC_A, "status.custom_name"),
					deviceState(MAC_A, "status.version"),
					deviceState(MAC_A, "status.operation_key"),
					deviceState(MAC_A, "status.mac_address"),
					deviceState(MAC_A, "info.unreachable"),
					deviceState(MAC_A, "control-status.ambient_temperature"),
					deviceState(MAC_A, "control-status.connected_to_cloud"),
					deviceState(MAC_A, "control-status.control_signal"),
					deviceState(MAC_A, "control-status.current_power"),
					deviceState(MAC_A, "control-status.lock_active"),
					deviceState(MAC_A, "control-status.open_window_active_now"),
					deviceState(MAC_A, "control-status.operation_mode"),
					deviceState(MAC_A, "control-status.raw_ambient_temperature"),
					deviceState(MAC_A, "control-status.set_temperature"),
					deviceState(MAC_A, "control-status.switched_on"),
					deviceState(MAC_A, "settings.temperature_calibration_offset"),
					deviceState(MAC_B, "status.name"),
					deviceState(MAC_B, "status.custom_name"),
					deviceState(MAC_B, "status.version"),
					deviceState(MAC_B, "status.operation_key"),
					deviceState(MAC_B, "status.mac_address"),
					deviceState(MAC_B, "info.unreachable"),
					deviceState(MAC_B, "control-status.ambient_temperature"),
					deviceState(MAC_B, "control-status.current_power"),
					deviceState(MAC_B, "settings.temperature_calibration_offset"),
					deviceState(MAC_B, "settings.limited_heating_power"),
				]);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
				await waitForState(harness, deviceState(MAC_B, "info.connection"), state => state.val === true);
				await waitForState(harness, `${INSTANCE}.info.connection`, state => state.val === true);
			});

			after(async () => {
				await Promise.all([closeTestServer(serverA), closeTestServer(serverB)]);
			});

			it("creates independent MAC-based trees and routes writes to the correct device", async function (this: Mocha.Context) {
				this.timeout(15000);
				logTestStart("creates separate MAC-based device trees");
				const harness = getTestHarness(getHarness);

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "control-status.current_power"))).val,
					410,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "control-status.current_power"))).val,
					820,
				);

				const expectedDeviceA = {
					"status.name": "generic",
					"status.custom_name": "Living room",
					"status.version": "1.2.3",
					"status.operation_key": "test-operation",
					"status.mac_address": MAC_A,
					"info.deviceType": "Unknown",
					"info.unreachable": false,
					"info.connection": true,
					"info.name": "Living room",
					"info.host": getTestServerHost(serverA),
					"control-status.ambient_temperature": 20.1,
					"control-status.connected_to_cloud": true,
					"control-status.control_signal": 50,
					"control-status.current_power": 410,
					"control-status.lock_active": "No lock",
					"control-status.open_window_active_now": "Disabled not active now",
					"control-status.operation_mode": "Control individually",
					"control-status.raw_ambient_temperature": 21.3,
					"control-status.set_temperature": 22,
					"control-status.switched_on": true,
					"settings.temperature_calibration_offset": 2,
				};
				const expectedDeviceB = {
					"status.name": "Mill Panel Heater",
					"status.custom_name": "Bedroom",
					"status.version": "1.2.3",
					"status.operation_key": "test-operation",
					"status.mac_address": MAC_B,
					"info.deviceType": "Panel",
					"info.unreachable": false,
					"info.connection": true,
					"info.name": "Bedroom",
					"info.host": getTestServerHost(serverB),
					"control-status.ambient_temperature": 19.4,
					"control-status.current_power": 820,
					"settings.temperature_calibration_offset": 2,
					"settings.limited_heating_power": 80,
				};
				for (const [stateId, expectedValue] of Object.entries(expectedDeviceA)) {
					assert.strictEqual(
						(await harness.states.getStateAsync(deviceState(MAC_A, stateId))).val,
						expectedValue,
						`Unexpected value for device A state ${stateId}.`,
					);
				}
				for (const [stateId, expectedValue] of Object.entries(expectedDeviceB)) {
					assert.strictEqual(
						(await harness.states.getStateAsync(deviceState(MAC_B, stateId))).val,
						expectedValue,
						`Unexpected value for device B state ${stateId}.`,
					);
				}

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.name"))).val,
					"Living room",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "info.name"))).val,
					"Bedroom",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.host"))).val,
					getTestServerHost(serverA),
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "info.host"))).val,
					getTestServerHost(serverB),
				);
				assert.strictEqual((await harness.states.getStateAsync(`${INSTANCE}.info.connection`)).val, true);

				const deviceAObject = await harness.objects.getObjectAsync(deviceRoot(MAC_A));
				const deviceBObject = await harness.objects.getObjectAsync(deviceRoot(MAC_B));
				assert.ok(deviceAObject);
				assert.ok(deviceBObject);
				assert.deepStrictEqual(deviceAObject.common.statusStates, { offlineId: "info.unreachable" });
				assert.deepStrictEqual(deviceBObject.common.statusStates, { offlineId: "info.unreachable" });
				const unreachableObject = await harness.objects.getObjectAsync(deviceState(MAC_A, "info.unreachable"));
				assert.ok(unreachableObject);
				assert.strictEqual(unreachableObject.common.role, "indicator.maintenance.unreach");
				assert.ok(await harness.objects.getObjectAsync(deviceState(MAC_B, "settings.limited_heating_power")));
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_B, "control-status.humidity")),
					null,
					"Panel heaters must not create the humidity state.",
				);
				for (const stateId of [
					"settings.additional_mode",
					"settings.controller_type",
					"settings.heating_level_percentage",
					"settings.limited_heating_power",
					"control-status.humidity",
				]) {
					assert.strictEqual(
						await harness.objects.getObjectAsync(deviceState(MAC_A, stateId)),
						null,
						`Generic device A must not create ${stateId}.`,
					);
				}
				assert.strictEqual(mockA.countRequests("GET", "/controller-type"), 0);
				assert.ok(mockB.countRequests("GET", "/controller-type") > 0);
				for (const stateId of ["settings.additional_mode", "settings.heating_level_percentage"]) {
					assert.strictEqual(
						await harness.objects.getObjectAsync(deviceState(MAC_B, stateId)),
						null,
						`Panel device B must not create ${stateId}.`,
					);
				}
				assert.ok(mockA.countRequests("GET", "/control-status") > 0);
				assert.ok(mockB.countRequests("GET", "/control-status") > 0);
				const writesBeforeA = mockA.countRequests("POST", "/set-temperature");
				const writesBeforeB = mockB.countRequests("POST", "/set-temperature");

				const writeA = mockA.waitForRequest("POST", "/set-temperature", mockA.requests.length);
				await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
					val: 23,
					ack: false,
				});
				assert.deepStrictEqual((await writeA).body, { type: "Normal", value: 23 });
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.set_temperature"),
					state => state.ack === true && state.val === 23,
				);
				assert.strictEqual(mockA.countRequests("POST", "/set-temperature"), writesBeforeA + 1);
				assert.strictEqual(mockB.countRequests("POST", "/set-temperature"), writesBeforeB);

				const writeB = mockB.waitForRequest("POST", "/set-temperature", mockB.requests.length);
				await harness.states.setStateAsync(deviceState(MAC_B, "control-status.set_temperature"), {
					val: 24,
					ack: false,
				});
				assert.deepStrictEqual((await writeB).body, { type: "Normal", value: 24 });
				await waitForState(
					harness,
					deviceState(MAC_B, "control-status.set_temperature"),
					state => state.ack === true && state.val === 24,
				);
				assert.strictEqual(mockA.countRequests("POST", "/set-temperature"), writesBeforeA + 1);
				assert.strictEqual(mockB.countRequests("POST", "/set-temperature"), writesBeforeB + 1);

				assert.strictEqual(mockA.countRequests("GET", "/oil-heater-power"), 0);
				assert.strictEqual(mockA.countRequests("GET", "/limited-heating-power"), 0);
				assert.strictEqual(mockA.countRequests("GET", "/additional-socket-mode"), 0);
				assert.strictEqual(mockB.countRequests("GET", "/oil-heater-power"), 0);
				assert.ok(mockB.countRequests("GET", "/limited-heating-power") > 0);
				assert.strictEqual(mockB.countRequests("GET", "/additional-socket-mode"), 0);
			});
		});

		suite("03 - One unavailable device does not block the others", getHarness => {
			let healthyServer: http.Server | undefined;
			let unavailablePort: number;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("03 - One unavailable device does not block the others");
				const harness = getTestHarness(getHarness);
				await seedDeviceTree(harness, MAC_OLD, {
					host: "previous-unconfigured-heater.test",
					connected: true,
					operationKey: "keep-this-value",
				});
				const healthyMock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					controlStatusOverrides: { current_power: 530 },
				});
				healthyServer = healthyMock.server;
				const healthyPort = await startTestServer(healthyServer);

				// Reserve the healthy port first so the closed port cannot be reused for it.
				const closedServer = http.createServer();
				unavailablePort = await startTestServer(closedServer);
				await closeTestServer(closedServer);
				await configureHarness(
					harness,
					[
						deviceConfig("Reachable device", healthyPort),
						deviceConfig("Unavailable device", unavailablePort),
					],
					{ apiTimeout: 3, pollInterval1: 5, pollInterval2: 60 },
				);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.current_power"),
					state => state.val === 530,
				);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
				await waitForState(harness, `${INSTANCE}.info.connection`, state => state.val === true);
				await waitForState(harness, deviceState(MAC_OLD, "info.connection"), state => state.val === false);
			});

			after(async () => closeTestServer(healthyServer));

			it("keeps the reachable device online and old unconfigured trees offline", async () => {
				const harness = getTestHarness(getHarness);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					true,
				);
				assert.strictEqual((await harness.states.getStateAsync(`${INSTANCE}.info.connection`)).val, true);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "info.connection"))).val,
					false,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "status.operation_key"))).val,
					"keep-this-value",
				);
				const oldDeviceObject = await harness.objects.getObjectAsync(deviceRoot(MAC_OLD));
				assert.ok(oldDeviceObject);
				assert.strictEqual(oldDeviceObject.native.host, "");
				assert.ok(typeof oldDeviceObject.native.retiredAt === "number");
			});
		});

		suite("04 - API response validation", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			let responseMode: ResponseMode = "valid";
			let currentPower = 750;
			const timeoutResponseDelay = 1500;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("04 - API response validation");
				const harness = getTestHarness(getHarness);
				mock = createTrackedServer(request => {
					if (request.path === "/status") {
						return createStatusResponse({ macAddress: MAC_A });
					}
					if (request.path === "/temperature-calibration-offset") {
						return createCalibrationResponse(2);
					}
					if (request.path === "/control-status") {
						switch (responseMode) {
							case "invalid-json":
								return { rawBody: "{invalid json" };
							case "empty":
								return { rawBody: "" };
							case "api-error":
								return { body: { status: "error" } };
							case "http-error":
								return { statusCode: 500, body: { status: "error" } };
							case "timeout":
								return {
									delayMs: timeoutResponseDelay,
									body: createControlStatusResponse({ current_power: currentPower }).body,
								};
							case "http-error-injection":
								return {
									statusCode: 500,
									rawBody: "Heater failure\r\nINFO: forged log entry",
								};
							case "oversized":
								return {
									rawBody: JSON.stringify({
										status: "ok",
										current_power: 999,
										padding: "x".repeat(1024 * 1024),
									}),
								};
							case "slow-stream": {
								const rawBody = JSON.stringify(
									createControlStatusResponse({ current_power: 900 }).body,
								);
								const chunkSize = Math.ceil(rawBody.length / 8);

								return {
									chunks: Array.from({ length: 8 }, (_, index) =>
										rawBody.slice(index * chunkSize, (index + 1) * chunkSize),
									).filter(Boolean),
									chunkIntervalMs: 250,
								};
							}
							case "split-utf8": {
								const rawBody = JSON.stringify(
									createControlStatusResponse({ lock_active: "Fenster geöffnet" }).body,
								);
								const bytes = Buffer.from(rawBody, "utf8");
								const character = Buffer.from("ö", "utf8");
								const characterOffset = bytes.indexOf(character);
								if (characterOffset < 0) {
									throw new Error(
										"The UTF-8 regression response does not contain its split character.",
									);
								}
								const splitOffset = characterOffset + 1;
								return {
									chunks: [bytes.subarray(0, splitOffset), bytes.subarray(splitOffset)],
									chunkIntervalMs: 1,
								};
							}
							case "valid":
								return createControlStatusResponse({ current_power: currentPower });
							default:
								return createControlStatusResponse({ current_power: currentPower });
						}
					}
					return { statusCode: 404, body: { status: "error" } };
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Response test", port)], {
					apiTimeout: 1,
					pollInterval1: 2,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.current_power"),
					state => state.val === 750,
				);
			});

			after(async () => closeTestServer(server));

			it("decodes UTF-8 characters split across response chunks", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.lock_active");
				responseMode = "split-utf8";

				await waitForPollingRequests(mock, "/control-status", 2);

				await waitForState(harness, stateId, state => state.ack === true && state.val === "Fenster geöffnet");
			});

			it("keeps the last valid value after malformed and unsuccessful responses", async function (this: Mocha.Context) {
				this.timeout(80000);
				logTestStart("keeps valid data after invalid API responses");
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.current_power");

				for (const mode of ["invalid-json", "empty", "api-error", "http-error"] as const) {
					responseMode = mode;
					await waitForPollingRequests(mock, "/control-status", 2);
					await new Promise(resolve => setTimeout(resolve, 100));
					const state = await harness.states.getStateAsync(stateId);
					assert.strictEqual(state.val, 750, `State changed after ${mode}.`);
					assert.strictEqual(state.ack, true);
					const alive = await harness.states.getStateAsync("system.adapter.millheater.0.alive");
					assert.strictEqual(alive?.val, true, `Adapter did not survive ${mode}.`);
				}
			});

			it("recovers after request timeouts", async function (this: Mocha.Context) {
				this.timeout(55000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.current_power");

				currentPower = 900;
				responseMode = "timeout";
				await waitForPollingRequests(mock, "/control-status", 2);
				await new Promise(resolve => setTimeout(resolve, timeoutResponseDelay + 200));
				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === true);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					false,
				);
				assert.strictEqual((await harness.states.getStateAsync(`${INSTANCE}.info.connection`)).val, false);
				assert.strictEqual((await harness.states.getStateAsync(stateId)).val, 750);

				currentPower = 800;
				responseMode = "valid";
				await waitForPollingRequests(mock, "/control-status", 2);
				await waitForState(harness, stateId, state => state.val === 800, 8000);
				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === false);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
				assert.strictEqual((await harness.states.getStateAsync(`${INSTANCE}.info.connection`)).val, true);
			});

			it("sanitizes line breaks in HTTP error responses", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);

				// CWE-117: External line breaks must not create forged log entries.
				responseMode = "http-error-injection";
				await waitForPollingRequests(mock, "/control-status", 2);
				await new Promise(resolve => setTimeout(resolve, 100));

				assert.ok(
					harness.hasLog(/Mill API response from .*: Heater failure INFO: forged log entry/, "error"),
					"Line breaks in external API responses must be replaced with spaces.",
				);
				assert.strictEqual(
					harness.hasLog(/^INFO: forged log entry$/, "error"),
					false,
					"The forged log entry must not appear as a separate log line.",
				);
			});

			it("rejects oversized API responses and recovers", async function (this: Mocha.Context) {
				this.timeout(55000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.current_power");

				// CWE-770: Oversized responses must be aborted.
				responseMode = "oversized";
				await waitForPollingRequests(mock, "/control-status", 2);

				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === true);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === false);

				assert.strictEqual(
					(await harness.states.getStateAsync(stateId)).val,
					800,
					"An oversized response must not overwrite the last valid value.",
				);

				// Recover the connection before testing the absolute timeout.
				currentPower = 810;
				responseMode = "valid";

				await waitForPollingRequests(mock, "/control-status", 2);
				await waitForState(harness, stateId, state => state.val === 810, 8000);
				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === false);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			it("applies the absolute timeout to continuously streaming responses", async function (this: Mocha.Context) {
				this.timeout(55000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.current_power");

				// CWE-770: Continuous data must not prevent the absolute timeout.
				responseMode = "slow-stream";

				await waitForPollingRequests(mock, "/control-status", 2);

				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === true, 5000);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === false, 5000);

				assert.strictEqual(
					(await harness.states.getStateAsync(stateId)).val,
					810,
					"A continuously streaming response must be aborted by the absolute timeout.",
				);

				assert.ok(
					harness.hasLog(/Total timeout calling \/control-status/, "warn"),
					"The absolute request timeout must be logged.",
				);

				// Verify that API communication recovers after the timeout.
				currentPower = 850;
				responseMode = "valid";

				await waitForPollingRequests(mock, "/control-status", 2);
				await waitForState(harness, stateId, state => state.val === 850, 8000);
				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === false);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});
		});

		suite("05 - Type-independent write operations", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			const failPostPaths: string[] = [];
			const failGetPaths: string[] = [];

			const predictiveHeatingType = { value: "Off" };

			const weeklyProgram = {
				value: [
					{ name: "Comfort", timestamp: 390 },
					{ name: "Away", timestamp: 480 },
				],
			};

			const weeklyProgramStateId = deviceState(MAC_A, "settings.weekly_program.timers");

			const initialWeeklyProgramJson = JSON.stringify([
				{ day: "Mon", time: "06:30", type: "Comfort" },
				{ day: "Mon", time: "08:00", type: "Away" },
			]);

			const initialNonRepeatableStart = new Date(2027, 1, 10, 8, 30);
			const initialNonRepeatableEnd = new Date(2027, 1, 12, 18, 45);

			const nonRepeatableTimers = {
				value: [
					{
						name: "Normal",
						timestamp: toUnixTimestampMinutes(initialNonRepeatableStart),
					},
					{
						name: "AlwaysHeating",
						timestamp: toUnixTimestampMinutes(initialNonRepeatableEnd),
					},
				],
			};

			const nonRepeatableTimersStateId = deviceState(MAC_A, "settings.non_repeatable_timers.timers");
			const nonRepeatableActiveStateId = deviceState(MAC_A, "settings.non_repeatable_timers.active");

			const initialNonRepeatableTimersJson = JSON.stringify([
				{
					time: formatLocalDateTime(initialNonRepeatableStart),
					type: "Normal",
				},
				{
					time: formatLocalDateTime(initialNonRepeatableEnd),
					type: "AlwaysHeating",
				},
			]);

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("05 - Type-independent write operations");

				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					failPostPaths,
					failGetPaths,
					macAddress: MAC_A,
					modelName: "generic",
					operationMode: "Independent device",
					timezoneOffset: 1440,
					predictiveHeatingType,
					weeklyProgram,
					nonRepeatableTimers,
				});

				server = mock.server;

				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Write test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForStates(harness, [
					deviceState(MAC_A, "control-status.set_temperature"),
					deviceState(MAC_A, "control-status.operation_mode"),
					deviceState(MAC_A, "settings.temperature_calibration_offset"),
					deviceState(MAC_A, "status.custom_name"),
					deviceState(MAC_A, "settings.predictive_heating_type"),
					deviceState(MAC_A, "settings.temperature.comfort"),
					deviceState(MAC_A, "settings.temperature.sleep"),
					deviceState(MAC_A, "settings.temperature.away"),
					weeklyProgramStateId,
					nonRepeatableTimersStateId,
					nonRepeatableActiveStateId,
				]);

				await waitForState(
					harness,
					weeklyProgramStateId,
					state => state.ack === true && state.val === initialWeeklyProgramJson,
				);

				await waitForState(
					harness,
					nonRepeatableTimersStateId,
					state => state.ack === true && state.val === initialNonRepeatableTimersJson,
				);

				await waitForState(
					harness,
					nonRepeatableActiveStateId,
					state => state.ack === true && state.val === true,
				);
			});

			after(async () => closeTestServer(server));

			// 05.1 - Initial values and independent settings
			describe("05.1 - Initial values and device settings", () => {
				it("reads the initial weekly program and non-repeatable timers", async () => {
					const harness = getTestHarness(getHarness);

					const weeklyProgramObject = await harness.objects.getObjectAsync(weeklyProgramStateId);
					assert.ok(weeklyProgramObject, "Weekly program state must exist.");
					assert.strictEqual(weeklyProgramObject.common.type, "string");
					assert.strictEqual(weeklyProgramObject.common.read, true);
					assert.strictEqual(weeklyProgramObject.common.write, true);

					const weeklyProgramState = await harness.states.getStateAsync(weeklyProgramStateId);
					assert.strictEqual(weeklyProgramState?.val, initialWeeklyProgramJson);
					assert.strictEqual(weeklyProgramState?.ack, true);

					assert.ok(
						mock.countRequests("GET", "/weekly-program") >= 1,
						"Weekly program must be read during initialization.",
					);

					const timersObject = await harness.objects.getObjectAsync(nonRepeatableTimersStateId);
					assert.ok(timersObject, "Non-repeatable timers state must exist.");
					assert.strictEqual(timersObject.common.type, "string");
					assert.strictEqual(timersObject.common.read, true);
					assert.strictEqual(timersObject.common.write, true);

					const activeObject = await harness.objects.getObjectAsync(nonRepeatableActiveStateId);
					assert.ok(activeObject, "Non-repeatable timers active state must exist.");
					assert.strictEqual(activeObject.common.type, "boolean");
					assert.strictEqual(activeObject.common.read, true);
					assert.strictEqual(activeObject.common.write, false);

					const timersState = await harness.states.getStateAsync(nonRepeatableTimersStateId);
					assert.strictEqual(timersState?.val, initialNonRepeatableTimersJson);
					assert.strictEqual(timersState?.ack, true);

					const activeState = await harness.states.getStateAsync(nonRepeatableActiveStateId);
					assert.strictEqual(activeState?.val, true);
					assert.strictEqual(activeState?.ack, true);

					assert.ok(
						mock.countRequests("GET", "/non-repeatable-timers") >= 1,
						"Non-repeatable timers must be read during initialization.",
					);
				});

				it("restores device values after failed write requests", async function (this: Mocha.Context) {
					this.timeout(30000);
					const harness = getTestHarness(getHarness);
					const cases: Array<{
						endpoint: string;
						readEndpoint: string;
						state: string;
						value: ioBroker.StateValue;
						expected: ioBroker.StateValue;
					}> = [
						{
							endpoint: "/child-lock",
							readEndpoint: "/child-lock",
							state: "settings.child_lock",
							value: true,
							expected: false,
						},
						{
							endpoint: "/cloud-communication",
							readEndpoint: "/cloud-communication",
							state: "system.cloud_communication",
							value: false,
							expected: true,
						},
						{
							endpoint: "/commercial-lock",
							readEndpoint: "/commercial-lock",
							state: "settings.commercial_lock",
							value: true,
							expected: false,
						},

						{
							endpoint: "/set-custom-name",
							readEndpoint: "/status",
							state: "status.custom_name",
							value: "Changed name",
							expected: "Test Heater",
						},
						{
							endpoint: "/operation-mode",
							readEndpoint: "/control-status",
							state: "control-status.operation_mode",
							value: "Control individually",
							expected: "Independent device",
						},
						{
							endpoint: "/set-temperature",
							readEndpoint: "/control-status",
							state: "control-status.set_temperature",
							value: 27,
							expected: 22,
						},
						{
							endpoint: "/set-temperature",
							readEndpoint: "/set-temperature",
							state: "settings.temperature.comfort",
							value: 29,
							expected: 22,
						},

						{
							endpoint: "/predictive-heating-type",
							readEndpoint: "/predictive-heating-type",
							state: "settings.predictive_heating_type",
							value: "Advanced",
							expected: "Off",
						},
						{
							endpoint: "/temperature-calibration-offset",
							readEndpoint: "/temperature-calibration-offset",
							state: "settings.temperature_calibration_offset",
							value: 9,
							expected: 2,
						},
					];

					for (const testCase of cases) {
						const stateId = deviceState(MAC_A, testCase.state);
						const requestOffset = mock.requests.length;
						failPostPaths.push(testCase.endpoint);
						const postPromise = mock.waitForRequest("POST", testCase.endpoint, requestOffset);
						try {
							await harness.states.setStateAsync(stateId, { val: testCase.value, ack: false });
							const postRequest = await postPromise;
							await mock.waitForRequest(
								"GET",
								testCase.readEndpoint,
								mock.requests.indexOf(postRequest) + 1,
							);
							await waitForState(
								harness,
								stateId,
								state => state.ack === true && state.val === testCase.expected,
							);
						} finally {
							failPostPaths.splice(failPostPaths.indexOf(testCase.endpoint), 1);
						}
					}

					// If both the POST and the recovery GET fail, the proposed value must remain unacknowledged.
					failPostPaths.push("/child-lock");
					failGetPaths.push("/child-lock");
					const requestOffset = mock.requests.length;
					const postPromise = mock.waitForRequest("POST", "/child-lock", requestOffset);
					try {
						await harness.states.setStateAsync(deviceState(MAC_A, "settings.child_lock"), {
							val: true,
							ack: false,
						});
						const postRequest = await postPromise;
						await mock.waitForRequest("GET", "/child-lock", mock.requests.indexOf(postRequest) + 1);
						const state = await harness.states.getStateAsync(deviceState(MAC_A, "settings.child_lock"));
						assert.strictEqual(state?.val, true);
						assert.strictEqual(state?.ack, false);
						assert.ok(harness.hasLog(/HTTP 500/, "error"), "A failed recovery GET must be logged.");
					} finally {
						failPostPaths.splice(failPostPaths.indexOf("/child-lock"), 1);
						failGetPaths.splice(failGetPaths.indexOf("/child-lock"), 1);
					}
				});

				it("writes temperature settings, predictive heating type, operation mode and calibration offset with validation", async function (this: Mocha.Context) {
					this.timeout(20000);

					const harness = getTestHarness(getHarness);

					const testsToRun = [
						{
							id: "control-status.set_temperature",
							endpoint: "/set-temperature",
							value: 35,
							body: { type: "Normal", value: 35 },
						},
						{
							id: "settings.predictive_heating_type",
							endpoint: "/predictive-heating-type",
							value: "Off",
							body: { predictive_heating_type: "Off" },
						},
						{
							id: "settings.predictive_heating_type",
							endpoint: "/predictive-heating-type",
							value: "Simple",
							body: { predictive_heating_type: "Simple" },
						},
						{
							id: "settings.predictive_heating_type",
							endpoint: "/predictive-heating-type",
							value: "Advanced",
							body: { predictive_heating_type: "Advanced" },
						},
						{
							id: "settings.temperature.comfort",
							endpoint: "/set-temperature",
							value: 5,
							body: { type: "Comfort", value: 5 },
						},
						{
							id: "settings.temperature.sleep",
							endpoint: "/set-temperature",
							value: 20,
							body: { type: "Sleep", value: 20 },
						},
						{
							id: "settings.temperature.away",
							endpoint: "/set-temperature",
							value: 35,
							body: { type: "Away", value: 35 },
						},
						{
							id: "control-status.operation_mode",
							endpoint: "/operation-mode",
							value: "Weekly program",
							body: { mode: "Weekly program" },
						},
						{
							id: "control-status.operation_mode",
							endpoint: "/operation-mode",
							value: "Off",
							body: { mode: "Off" },
						},
						{
							id: "settings.temperature_calibration_offset",
							endpoint: "/temperature-calibration-offset",
							value: -30,
							body: { value: -30 },
						},
					];

					for (const test of testsToRun) {
						const stateId = deviceState(MAC_A, test.id);
						const requestPromise = mock.waitForRequest("POST", test.endpoint, mock.requests.length);

						await harness.states.setStateAsync(stateId, {
							val: test.value,
							ack: false,
						});

						const request = await requestPromise;
						assert.deepStrictEqual(request.body, test.body);

						await waitForState(harness, stateId, state => state.ack === true && state.val === test.value);
					}

					// Temperatures outside the allowed range must be rejected.
					for (const stateId of [
						"control-status.set_temperature",
						"settings.temperature.comfort",
						"settings.temperature.sleep",
						"settings.temperature.away",
					]) {
						for (const invalidTemperature of [4, 36]) {
							await mock.assertNoRequestAfter(
								async () => {
									await harness.states.setStateAsync(deviceState(MAC_A, stateId), {
										val: invalidTemperature,
										ack: false,
									});
								},
								"POST",
								"/set-temperature",
							);
						}
					}

					// A locally rejected write must immediately restore the value reported by the device.
					const normalTemperatureStateId = deviceState(MAC_A, "control-status.set_temperature");
					await waitForState(
						harness,
						normalTemperatureStateId,
						state => state.ack === true && state.val === 35,
					);
					for (const invalidValue of [4, "invalid"] as const) {
						const requestIndex = mock.requests.length;
						const postCountBefore = mock.countRequests("POST", "/set-temperature");
						const readback = mock.waitForRequest("GET", "/control-status", requestIndex);
						await harness.states.setStateAsync(normalTemperatureStateId, { val: invalidValue, ack: false });
						await readback;
						await waitForState(
							harness,
							normalTemperatureStateId,
							state => state.ack === true && state.val === 35,
						);
						assert.strictEqual(
							mock.countRequests("POST", "/set-temperature"),
							postCountBefore,
							"A locally rejected temperature must not be sent to the heater.",
						);
					}

					for (const invalidType of ["Invalid", ""]) {
						await mock.assertNoRequestAfter(
							async () => {
								await harness.states.setStateAsync(
									deviceState(MAC_A, "settings.predictive_heating_type"),
									{
										val: invalidType,
										ack: false,
									},
								);
							},
							"POST",
							"/predictive-heating-type",
						);
					}

					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(deviceState(MAC_A, "control-status.operation_mode"), {
								val: "not-a-valid-mode",
								ack: false,
							});
						},
						"POST",
						"/operation-mode",
					);

					for (const invalidOffset of [-31, 31]) {
						await mock.assertNoRequestAfter(
							async () => {
								await harness.states.setStateAsync(
									deviceState(MAC_A, "settings.temperature_calibration_offset"),
									{
										val: invalidOffset,
										ack: false,
									},
								);
							},
							"POST",
							"/temperature-calibration-offset",
						);
					}
				});

				// 05.2 - Weekly program
			});
			describe("05.2 - Weekly program", () => {
				it("refreshes the weekly program during slow polling", async function (this: Mocha.Context) {
					this.timeout(40000);

					const harness = getTestHarness(getHarness);

					const expectedProgram = [
						{ day: "Mon", time: "07:15", type: "Sleep" },
						{ day: "Wed", time: "08:30", type: "Comfort" },
					];

					const readsBefore = mock.countRequests("GET", "/weekly-program");
					const pollingRequest = waitForPollingRequests(mock, "/weekly-program", 7);

					// Simulate a change made directly on the heater.
					weeklyProgram.value = [
						{ name: "Sleep", timestamp: 435 },
						{ name: "Comfort", timestamp: 3390 },
					];

					await pollingRequest;

					assert.ok(mock.countRequests("GET", "/weekly-program") > readsBefore);

					await waitForState(
						harness,
						weeklyProgramStateId,
						state => state.ack === true && state.val === JSON.stringify(expectedProgram),
					);
				});

				it("sets the weekly program and converts local entries to Mill timestamps", async function (this: Mocha.Context) {
					this.timeout(15000);

					const harness = getTestHarness(getHarness);

					const program = [
						{ day: "Mon", time: "06:30", type: "Comfort" },
						{ day: "Mon", time: "08:00", type: "Away" },
						{ day: "Tue", time: "06:30", type: "Sleep" },
					];

					const expectedTimers = [
						{ name: "Comfort", timestamp: 390 },
						{ name: "Away", timestamp: 480 },
						{ name: "Sleep", timestamp: 1830 },
					];

					const requestPromise = mock.waitForRequest("POST", "/weekly-program", mock.requests.length);

					await harness.states.setStateAsync(weeklyProgramStateId, {
						val: JSON.stringify(program),
						ack: false,
					});

					const request = await requestPromise;

					assert.deepStrictEqual(request.body, { timers: expectedTimers });

					await waitForState(
						harness,
						weeklyProgramStateId,
						state => state.ack === true && state.val === JSON.stringify(program),
					);
				});

				it("rejects invalid weekly programs without sending POST requests", async function (this: Mocha.Context) {
					this.timeout(20000);

					const harness = getTestHarness(getHarness);

					const invalidPrograms = [
						"invalid-json",
						JSON.stringify({ day: "Mon", time: "06:30", type: "Comfort" }),
						JSON.stringify([{ day: "Monday", time: "06:30", type: "Comfort" }]),
						JSON.stringify([{ day: "Mon", time: "24:00", type: "Comfort" }]),
						JSON.stringify([{ day: "Mon", time: "06:30", type: "Invalid" }]),
						JSON.stringify([
							{ day: "Mon", time: "06:30", type: "Comfort" },
							{ day: "Mon", time: "06:30", type: "Away" },
						]),
						JSON.stringify(
							Array.from({ length: 85 }, (_, index) => ({
								day: "Mon",
								time: `${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`,
								type: "Comfort",
							})),
						),
					];

					const postsBefore = mock.countRequests("POST", "/weekly-program");

					for (const invalidProgram of invalidPrograms) {
						await mock.assertNoRequestAfter(
							async () => {
								await harness.states.setStateAsync(weeklyProgramStateId, {
									val: invalidProgram,
									ack: false,
								});
							},
							"POST",
							"/weekly-program",
						);
					}

					assert.strictEqual(
						mock.countRequests("POST", "/weekly-program"),
						postsBefore,
						"Invalid weekly programs must never be sent to the Mill API.",
					);
				});

				it("accepts exactly 84 weekly program entries", async function (this: Mocha.Context) {
					this.timeout(15000);

					const harness = getTestHarness(getHarness);
					const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

					const program = Array.from({ length: 84 }, (_, index) => {
						const dayIndex = Math.floor(index / 12);
						const minuteOfDay = (index % 12) * 120;

						return {
							day: days[dayIndex],
							time: `${String(Math.floor(minuteOfDay / 60)).padStart(2, "0")}:${String(minuteOfDay % 60).padStart(2, "0")}`,
							type: "Comfort",
						};
					});

					const expectedTimers = program.map((entry, index) => ({
						name: entry.type,
						timestamp: Math.floor(index / 12) * 1440 + (index % 12) * 120,
					}));

					const requestPromise = mock.waitForRequest("POST", "/weekly-program", mock.requests.length);

					await harness.states.setStateAsync(weeklyProgramStateId, {
						val: JSON.stringify(program),
						ack: false,
					});

					const request = await requestPromise;

					assert.deepStrictEqual(request.body, { timers: expectedTimers });

					await waitForState(
						harness,
						weeklyProgramStateId,
						state => state.ack === true && state.val === JSON.stringify(program),
					);
				});

				// 05.3 - Non-repeatable timers and auxiliary settings
			});
			describe("05.3 - Non-repeatable timers and auxiliary settings", () => {
				it("refreshes non-repeatable timers during slow polling", async function (this: Mocha.Context) {
					this.timeout(40000);

					const harness = getTestHarness(getHarness);

					const externalStart = new Date(2027, 2, 5, 9, 15);
					const externalEnd = new Date(2027, 2, 8, 20, 0);

					const expectedTimers = [
						{
							time: formatLocalDateTime(externalStart),
							type: "Off",
						},
						{
							time: formatLocalDateTime(externalEnd),
							type: "Normal",
						},
					];

					const readsBefore = mock.countRequests("GET", "/non-repeatable-timers");
					const pollingRequest = waitForPollingRequests(mock, "/non-repeatable-timers", 7);

					// Simulate a change made directly on the heater.
					nonRepeatableTimers.value = [
						{
							name: "Off",
							timestamp: toUnixTimestampMinutes(externalStart),
						},
						{
							name: "Normal",
							timestamp: toUnixTimestampMinutes(externalEnd),
						},
					];

					await pollingRequest;

					assert.ok(mock.countRequests("GET", "/non-repeatable-timers") > readsBefore);

					await waitForState(
						harness,
						nonRepeatableTimersStateId,
						state => state.ack === true && state.val === JSON.stringify(expectedTimers),
					);
				});

				it("sets non-repeatable timers using local date/time and reads them back", async function (this: Mocha.Context) {
					this.timeout(15000);

					const harness = getTestHarness(getHarness);

					const firstDate = new Date(2027, 3, 10, 8, 30);
					const secondDate = new Date(2027, 3, 12, 18, 45);

					// Deliberately use reverse order to verify sorting before sending.
					const timers = [
						{
							time: formatLocalDateTime(secondDate),
							type: "Off",
						},
						{
							time: formatLocalDateTime(firstDate),
							type: "AlwaysHeating",
						},
					];

					const expectedApiTimers = [
						{
							value_type: "AlwaysHeating",
							time: toUnixTimestampMinutes(firstDate),
						},
						{
							value_type: "Off",
							time: toUnixTimestampMinutes(secondDate),
						},
					];

					const requestOffset = mock.requests.length;
					const writePromise = mock.waitForRequest("POST", "/non-repeatable-timers", requestOffset);

					await harness.states.setStateAsync(nonRepeatableTimersStateId, {
						val: JSON.stringify(timers),
						ack: false,
					});

					const writeRequest = await writePromise;

					assert.deepStrictEqual(writeRequest.body, {
						non_repeatable_timers: expectedApiTimers,
					});

					const readBackPromise = mock.waitForRequest(
						"GET",
						"/non-repeatable-timers",
						mock.requests.indexOf(writeRequest) + 1,
					);

					await readBackPromise;

					const expectedState = JSON.stringify([
						{
							time: formatLocalDateTime(firstDate),
							type: "AlwaysHeating",
						},
						{
							time: formatLocalDateTime(secondDate),
							type: "Off",
						},
					]);

					await waitForState(
						harness,
						nonRepeatableTimersStateId,
						state => state.ack === true && state.val === expectedState,
					);

					assert.deepStrictEqual(nonRepeatableTimers.value, [
						{
							name: "AlwaysHeating",
							timestamp: expectedApiTimers[0].time,
						},
						{
							name: "Off",
							timestamp: expectedApiTimers[1].time,
						},
					]);
				});

				it("rejects invalid non-repeatable timer lists without sending POST requests", async function (this: Mocha.Context) {
					this.timeout(30000);

					const harness = getTestHarness(getHarness);

					const duplicateTime = formatLocalDateTime(new Date(2027, 5, 10, 8, 30));

					const invalidPrograms = [
						"{",
						"null",
						"{}",
						JSON.stringify({ time: duplicateTime, type: "Normal" }),
						JSON.stringify([{ time: 123, type: "Normal" }]),
						JSON.stringify([{ time: "31.02.2027 12:30", type: "Normal" }]),
						JSON.stringify([{ time: "2027-06-10T08:30", type: "Normal" }]),
						JSON.stringify([{ time: "10.06.2027 12:30", type: "Comfort" }]),
						JSON.stringify([{ time: "31.12.1969 23:59", type: "Normal" }]),
						JSON.stringify([{ time: duplicateTime, type: "Normal", extra: true }]),
						JSON.stringify([
							{ time: duplicateTime, type: "Normal" },
							{ time: duplicateTime, type: "Off" },
						]),
						JSON.stringify(
							Array.from({ length: 85 }, (_, index) => ({
								time: formatLocalDateTime(new Date(2027, 5, 1, 0, index)),
								type: "Normal",
							})),
						),
					];

					const postsBefore = mock.countRequests("POST", "/non-repeatable-timers");

					for (const invalidProgram of invalidPrograms) {
						const restoreRequest = mock.waitForRequest(
							"GET",
							"/non-repeatable-timers",
							mock.requests.length,
						);

						await mock.assertNoRequestAfter(
							async () => {
								await harness.states.setStateAsync(nonRepeatableTimersStateId, {
									val: invalidProgram,
									ack: false,
								});

								// Invalid input must trigger a GET to restore the current API values.
								await restoreRequest;
							},
							"POST",
							"/non-repeatable-timers",
						);
					}

					assert.strictEqual(
						mock.countRequests("POST", "/non-repeatable-timers"),
						postsBefore,
						"Invalid non-repeatable timer lists must never be sent to the Mill API.",
					);
				});

				it("accepts exactly 84 non-repeatable timers", async function (this: Mocha.Context) {
					this.timeout(15000);

					const harness = getTestHarness(getHarness);
					const start = new Date(2027, 4, 1, 0, 0);

					const timers = Array.from({ length: 84 }, (_, index) => {
						const date = new Date(start.getTime() + index * 60_000);

						return {
							time: formatLocalDateTime(date),
							type: "Normal",
						};
					});

					const expectedApiTimers = timers.map((timer, index) => ({
						value_type: timer.type,
						time: toUnixTimestampMinutes(new Date(start.getTime() + index * 60_000)),
					}));

					const writePromise = mock.waitForRequest("POST", "/non-repeatable-timers", mock.requests.length);

					await harness.states.setStateAsync(nonRepeatableTimersStateId, {
						val: JSON.stringify(timers),
						ack: false,
					});

					const request = await writePromise;

					assert.deepStrictEqual(request.body, {
						non_repeatable_timers: expectedApiTimers,
					});

					await waitForState(
						harness,
						nonRepeatableTimersStateId,
						state => state.ack === true && state.val === JSON.stringify(timers),
					);

					assert.strictEqual(nonRepeatableTimers.value.length, 84);
				});

				it("clears all non-repeatable timers with an empty list", async function (this: Mocha.Context) {
					this.timeout(15000);

					const harness = getTestHarness(getHarness);

					const writePromise = mock.waitForRequest("POST", "/non-repeatable-timers", mock.requests.length);

					await harness.states.setStateAsync(nonRepeatableTimersStateId, {
						val: "[]",
						ack: false,
					});

					const request = await writePromise;

					assert.deepStrictEqual(request.body, {
						non_repeatable_timers: [],
					});

					await waitForState(
						harness,
						nonRepeatableTimersStateId,
						state => state.ack === true && state.val === "[]",
					);

					assert.deepStrictEqual(nonRepeatableTimers.value, []);
				});

				it("sets a custom name and validates its length", async function (this: Mocha.Context) {
					this.timeout(15000);

					const harness = getTestHarness(getHarness);
					const stateId = deviceState(MAC_A, "status.custom_name");
					const endpoint = "/set-custom-name";
					const postsBefore = mock.countRequests("POST", endpoint);

					const stateObject = await harness.objects.getObjectAsync(stateId);
					assert.ok(stateObject);
					assert.strictEqual(stateObject.common.write, true);

					// Test valid names, including the maximum allowed length.
					for (const name of ["Wohnzimmer", "X".repeat(32)]) {
						const requestPromise = mock.waitForRequest("POST", endpoint, mock.requests.length);

						await harness.states.setStateAsync(stateId, {
							val: name,
							ack: false,
						});

						const request = await requestPromise;
						assert.deepStrictEqual(request.body, { device_name: name });

						await waitForState(harness, stateId, state => state.ack === true && state.val === name);
					}

					// Empty and whitespace-only names must be rejected.
					for (const invalidName of ["", "   "]) {
						await mock.assertNoRequestAfter(
							async () => {
								await harness.states.setStateAsync(stateId, {
									val: invalidName,
									ack: false,
								});
							},
							"POST",
							endpoint,
						);
					}

					// Names longer than 32 characters must be rejected.
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(stateId, {
								val: "X".repeat(33),
								ack: false,
							});
						},
						"POST",
						endpoint,
					);

					assert.strictEqual(
						mock.countRequests("POST", endpoint),
						postsBefore + 2,
						"Only the two valid names must reach the Mill API during this test.",
					);
				});

				it("refreshes the predictive heating type during slow polling", async function (this: Mocha.Context) {
					this.timeout(40000);

					const harness = getTestHarness(getHarness);
					const stateId = deviceState(MAC_A, "settings.predictive_heating_type");

					// Simulate an external change on the heater.
					const requestPromise = waitForPollingRequests(mock, "/predictive-heating-type", 7);

					predictiveHeatingType.value = "Simple";

					await requestPromise;

					await waitForState(harness, stateId, state => state.ack === true && state.val === "Simple");
				});

				it("reboots the heater controller without a request body and accepts an empty response", async function (this: Mocha.Context) {
					this.timeout(10000);

					const harness = getTestHarness(getHarness);
					const stateId = deviceState(MAC_A, "system.reboot");

					assert.ok(await harness.objects.getObjectAsync(stateId), "Reboot button must exist.");

					const requestPromise = mock.waitForRequest("POST", "/reboot", mock.requests.length);

					await harness.states.setStateAsync(stateId, {
						val: true,
						ack: false,
					});

					const request = await requestPromise;

					assert.strictEqual(request.body, undefined, "Reboot request must not contain a body.");
					assert.strictEqual(request.rawBody, "", "Reboot request body must be empty.");

					await waitForState(harness, stateId, state => state.ack === true && state.val === false);

					assert.strictEqual(
						mock.countRequests("POST", "/reboot"),
						1,
						"Reboot must be triggered exactly once.",
					);

					assert.ok(
						harness.hasLog(/Heater controller reboot completed/, "info"),
						"An empty successful API response must be accepted as a successful reboot.",
					);
				});
			});
		});
		suite("06 - Oil heater", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const failPostPaths: string[] = [];

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("06 - Oil heater");
				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({
					failPostPaths,
					macAddress: MAC_A,
					modelName: "Mill Oil Heater",
					heatingLevelPercentage: 40,
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Oil heater", port)]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "settings.heating_level_percentage"),
					state => state.val === 40,
				);
			});

			after(async () => closeTestServer(server));

			it("creates and uses only oil-specific data points", async function (this: Mocha.Context) {
				this.timeout(15000);
				const harness = getTestHarness(getHarness);
				assert.ok(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.heating_level_percentage")),
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.limited_heating_power")),
					null,
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.additional_mode")),
					null,
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.controller_type")),
					null,
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "control-status.humidity")),
					null,
					"Oil heaters must not create the humidity state.",
				);
				assert.strictEqual(mock.countRequests("GET", "/controller-type"), 0);
				assert.ok(mock.countRequests("GET", "/oil-heater-power") > 0);
				assert.strictEqual(mock.countRequests("GET", "/limited-heating-power"), 0);
				assert.strictEqual(mock.countRequests("GET", "/additional-socket-mode"), 0);

				for (const value of [40, 60, 100]) {
					const requestPromise = mock.waitForRequest("POST", "/oil-heater-power", mock.requests.length);
					await harness.states.setStateAsync(deviceState(MAC_A, "settings.heating_level_percentage"), {
						val: value,
						ack: false,
					});
					assert.deepStrictEqual((await requestPromise).body, { heating_level_percentage: value });
					await waitForState(
						harness,
						deviceState(MAC_A, "settings.heating_level_percentage"),
						state => state.ack === true && state.val === value,
					);
				}

				// A failed oil-power write must restore the last value reported by the device.
				const oilStateId = deviceState(MAC_A, "settings.heating_level_percentage");
				const oilRequestOffset = mock.requests.length;
				failPostPaths.push("/oil-heater-power");
				const oilWritePromise = mock.waitForRequest("POST", "/oil-heater-power", oilRequestOffset);
				try {
					await harness.states.setStateAsync(oilStateId, { val: 60, ack: false });
					const oilWriteRequest = await oilWritePromise;
					await mock.waitForRequest("GET", "/oil-heater-power", mock.requests.indexOf(oilWriteRequest) + 1);
					await waitForState(harness, oilStateId, state => state.ack === true && state.val === 100);
				} finally {
					failPostPaths.splice(failPostPaths.indexOf("/oil-heater-power"), 1);
				}

				for (const value of [20, 80]) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(
								deviceState(MAC_A, "settings.heating_level_percentage"),
								{
									val: value,
									ack: false,
								},
							);
						},
						"POST",
						"/oil-heater-power",
					);
				}
			});
		});

		suite("07 - Panel heater", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const controllerType = { value: "pid" };

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("07 - Panel heater");
				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "Mill Panel Heater",
					limitedHeatingPower: 100,
					controllerType,
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Panel heater", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 10,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "settings.limited_heating_power"),
					state => state.val === 100,
				);
				await waitForState(
					harness,
					deviceState(MAC_A, "settings.controller_type"),
					state => state.val === "pid",
				);
			});

			after(async () => closeTestServer(server));

			it("creates and uses only panel-specific data points", async () => {
				const harness = getTestHarness(getHarness);
				assert.ok(await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.limited_heating_power")));
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.heating_level_percentage")),
					null,
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.additional_mode")),
					null,
				);
				assert.ok(mock.countRequests("GET", "/limited-heating-power") > 0);
				assert.strictEqual(mock.countRequests("GET", "/oil-heater-power"), 0);
				assert.strictEqual(mock.countRequests("GET", "/additional-socket-mode"), 0);

				for (const value of [10, 80, 100]) {
					const requestPromise = mock.waitForRequest("POST", "/limited-heating-power", mock.requests.length);
					await harness.states.setStateAsync(deviceState(MAC_A, "settings.limited_heating_power"), {
						val: value,
						ack: false,
					});
					assert.deepStrictEqual((await requestPromise).body, { limited_heating_power: value });
					await waitForState(
						harness,
						deviceState(MAC_A, "settings.limited_heating_power"),
						state => state.ack === true && state.val === value,
					);
				}

				for (const value of [9, 101, 50.5]) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(deviceState(MAC_A, "settings.limited_heating_power"), {
								val: value,
								ack: false,
							});
						},
						"POST",
						"/limited-heating-power",
					);
				}
			});
			it("reads and changes the controller type with validation", async function (this: Mocha.Context) {
				this.timeout(60000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "settings.controller_type");
				const object = await harness.objects.getObjectAsync(stateId);

				assert.ok(object, "Controller type state must exist.");
				assert.deepStrictEqual(object.common.states, {
					pid: "PID",
					hysteresis_or_slow_pid: "Slow PID",
				});
				assert.ok(
					mock.countRequests("GET", "/controller-type") > 0,
					"Controller type must be read during initialization.",
				);

				// Test both supported controller types.
				for (const value of ["hysteresis_or_slow_pid", "pid"] as const) {
					const requestPromise = mock.waitForRequest("POST", "/controller-type", mock.requests.length);

					await harness.states.setStateAsync(stateId, {
						val: value,
						ack: false,
					});

					const request = await requestPromise;
					assert.deepStrictEqual(request.body, { regulator_type: value });

					await waitForState(harness, stateId, state => state.ack === true && state.val === value);
				}

				// "unknown" means no change in the Mill API and is not an allowed selection.
				for (const invalidValue of ["unknown", "invalid"]) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(stateId, {
								val: invalidValue,
								ack: false,
							});
						},
						"POST",
						"/controller-type",
					);
				}

				// Non-string values must also be rejected.
				await mock.assertNoRequestAfter(
					async () => {
						await harness.states.setStateAsync(stateId, {
							val: 123,
							ack: false,
						});
					},
					"POST",
					"/controller-type",
				);

				// A change made directly on the heater must be detected by slow polling.
				// A fast-polling request can briefly hold the shared API mutex and cause this endpoint to be skipped.
				const pollingRequest = waitForPollingRequests(mock, "/controller-type", 10);
				controllerType.value = "hysteresis_or_slow_pid";

				// Wait for the next successful read; a skipped slow-polling cycle is retried in the following cycle.
				await pollingRequest;
				await waitForState(
					harness,
					stateId,
					state => state.ack === true && state.val === "hysteresis_or_slow_pid",
				);
			});
		});

		suite("07a - Storage heater", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const controllerType = { value: "hysteresis_or_slow_pid" };

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("07a - Storage heater");

				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "Mill Storage Heater",
					controllerType,
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Storage heater", port)]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForState(
					harness,
					deviceState(MAC_A, "settings.controller_type"),
					state => state.val === controllerType.value,
				);
			});

			after(async () => closeTestServer(server));

			it("recognizes storage heaters and supports controller type changes", async () => {
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "settings.controller_type");

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.deviceType"))).val,
					"Storage",
				);

				const object = await harness.objects.getObjectAsync(stateId);
				assert.ok(object, "Storage heater must have a controller type state.");
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "control-status.humidity")),
					null,
					"Storage heaters must not create the humidity state.",
				);

				assert.ok(
					mock.countRequests("GET", "/controller-type") > 0,
					"Storage heater must read its controller type.",
				);

				const requestPromise = mock.waitForRequest("POST", "/controller-type", mock.requests.length);

				await harness.states.setStateAsync(stateId, {
					val: "pid",
					ack: false,
				});

				const request = await requestPromise;
				assert.deepStrictEqual(request.body, { regulator_type: "pid" });

				await waitForState(harness, stateId, state => state.ack === true && state.val === "pid");
			});
		});

		suite("08 - Wi-Fi socket", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const failPostPaths: string[] = [];
			const controlStatusOverrides: Record<string, unknown> = { humidity: 45.6 };

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("08 - Wi-Fi socket");
				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({
					failPostPaths,
					macAddress: MAC_A,
					modelName: "Mill HeaterGen3Socket",
					additionalMode: 3,
					controlStatusOverrides,
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Socket", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 10,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(harness, deviceState(MAC_A, "settings.additional_mode"), state => state.val === 3);
				await waitForState(harness, deviceState(MAC_A, "control-status.humidity"), state => state.val === 45.6);
			});

			after(async () => closeTestServer(server));

			it("creates and uses only socket-specific data points", async () => {
				const harness = getTestHarness(getHarness);
				const humidityStateId = deviceState(MAC_A, "control-status.humidity");
				const humidityObject = await harness.objects.getObjectAsync(humidityStateId);
				assert.ok(humidityObject, "Wi-Fi Socket must create the humidity state.");
				assert.strictEqual(humidityObject.common.type, "number");
				assert.strictEqual(humidityObject.common.role, "value.humidity");
				assert.strictEqual(humidityObject.common.unit, "%");
				assert.strictEqual(humidityObject.common.read, true);
				assert.strictEqual(humidityObject.common.write, false);
				assert.strictEqual((await harness.states.getStateAsync(humidityStateId)).val, 45.6);
				assert.ok(await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.additional_mode")));
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.heating_level_percentage")),
					null,
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.limited_heating_power")),
					null,
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.controller_type")),
					null,
				);
				assert.strictEqual(mock.countRequests("GET", "/controller-type"), 0);
				assert.ok(mock.countRequests("GET", "/additional-socket-mode") > 0);
				assert.strictEqual(mock.countRequests("GET", "/oil-heater-power"), 0);
				assert.strictEqual(mock.countRequests("GET", "/limited-heating-power"), 0);

				for (const value of [0, 2, 4]) {
					const requestPromise = mock.waitForRequest("POST", "/additional-socket-mode", mock.requests.length);
					await harness.states.setStateAsync(deviceState(MAC_A, "settings.additional_mode"), {
						val: value,
						ack: false,
					});
					assert.deepStrictEqual((await requestPromise).body, { additional_mode: value });
					await waitForState(
						harness,
						deviceState(MAC_A, "settings.additional_mode"),
						state => state.ack === true && state.val === value,
					);
				}

				// A failed additional-mode write must restore the device value.
				const additionalModeStateId = deviceState(MAC_A, "settings.additional_mode");
				const additionalModeOffset = mock.requests.length;
				failPostPaths.push("/additional-socket-mode");
				const additionalModeWrite = mock.waitForRequest(
					"POST",
					"/additional-socket-mode",
					additionalModeOffset,
				);
				try {
					await harness.states.setStateAsync(additionalModeStateId, { val: 2, ack: false });
					const writeRequest = await additionalModeWrite;
					await mock.waitForRequest(
						"GET",
						"/additional-socket-mode",
						mock.requests.indexOf(writeRequest) + 1,
					);
					await waitForState(harness, additionalModeStateId, state => state.ack === true && state.val === 4);
				} finally {
					failPostPaths.splice(failPostPaths.indexOf("/additional-socket-mode"), 1);
				}

				for (const value of [-1, 5, 2.5]) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(deviceState(MAC_A, "settings.additional_mode"), {
								val: value,
								ack: false,
							});
						},
						"POST",
						"/additional-socket-mode",
					);
				}
			});

			it("updates humidity during fast polling and ignores missing or invalid values", async function (this: Mocha.Context) {
				this.timeout(120000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.humidity");

				controlStatusOverrides.humidity = 53.26;
				await waitForPollingRequests(mock, "/control-status", 4);
				await waitForState(harness, stateId, state => state.val === 53.3, 10000);

				for (const invalidHumidity of [undefined, null, -1, 100.1, "50"]) {
					if (invalidHumidity === undefined) {
						delete controlStatusOverrides.humidity;
					} else {
						controlStatusOverrides.humidity = invalidHumidity;
					}

					// Wait for the invalid response and one subsequent poll to ensure it was processed.
					await waitForPollingRequests(mock, "/control-status", 4, 2);

					assert.strictEqual(
						(await harness.states.getStateAsync(stateId)).val,
						53.3,
						"Invalid humidity values must not overwrite the last valid value.",
					);
				}
			});
		});

		suite(
			"09 - Model-specific write protection, acknowledges unsupported writes without API requests",
			getHarness => {
				let server: http.Server | undefined;
				let mock: TrackedServer;

				before(async function (this: Mocha.Context) {
					this.timeout(35000);
					logSuiteStart("09 - Model-specific write protection");
					const harness = getTestHarness(getHarness);
					await seedDeviceTree(harness, MAC_A, {
						name: "Previously an oil heater",
						host: "previously-configured-heater.test",
						seedAllModelStates: true,
					});
					mock = createDeviceMock({ macAddress: MAC_A, modelName: "Mill Convection Heater" });
					server = mock.server;
					const port = await startTestServer(server);
					await configureHarness(harness, [deviceConfig("Generic heater", port)]);
					await harness.startAdapterAndWait();
					await waitForAdapterLogs(harness, [
						{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					]);
					await waitForState(harness, deviceState(MAC_A, "status.mac_address"), state => state.val === MAC_A);
					await waitForState(
						harness,
						deviceState(MAC_A, "control-status.current_power"),
						state => state.val === 750,
					);
				});

				after(async () => closeTestServer(server));

				it("keeps legacy model datapoints but does not send unsupported writes", async () => {
					const harness = getTestHarness(getHarness);
					assert.strictEqual(
						(await harness.states.getStateAsync(deviceState(MAC_A, "status.name"))).val,
						"Mill Convection Heater",
					);
					assert.strictEqual(
						(await harness.states.getStateAsync(deviceState(MAC_A, "info.deviceType"))).val,
						"Convection",
					);
					assert.strictEqual(
						await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.controller_type")),
						null,
					);
					assert.strictEqual(mock.countRequests("GET", "/controller-type"), 0);
					const unsupportedWrites = [
						{
							id: "settings.heating_level_percentage",
							value: 60,
							attemptedValue: 100,
							endpoint: "/oil-heater-power",
						},
						{
							id: "settings.limited_heating_power",
							value: 80,
							attemptedValue: 90,
							endpoint: "/limited-heating-power",
						},
						{
							id: "settings.additional_mode",
							value: 3,
							attemptedValue: 4,
							endpoint: "/additional-socket-mode",
						},
					];

					for (const test of unsupportedWrites) {
						const stateId = deviceState(MAC_A, test.id);
						assert.ok(await harness.objects.getObjectAsync(stateId), `${test.id} must be preserved.`);
						assert.strictEqual((await harness.states.getStateAsync(stateId)).val, test.value);
						assert.strictEqual(mock.countRequests("GET", test.endpoint), 0);
						await mock.assertNoRequestAfter(
							async () => {
								await harness.states.setStateAsync(stateId, { val: test.attemptedValue, ack: false });
								// Wait until the unsupported write is reset and acknowledged.
								await waitForState(harness, stateId, state => state.ack === true && state.val === null);
							},
							"POST",
							test.endpoint,
						);
						assert.strictEqual(mock.countRequests("POST", test.endpoint), 0);
						assert.ok(await harness.objects.getObjectAsync(stateId), `${test.id} must not be deleted.`);
					}
				});
			},
		);

		suite("10 - API request serialization", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			let delayNextControlStatus = false;
			let delayNextSetTemperature = false;
			let reportedSetTemperature = 22;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("10 - API request serialization");
				const harness = getTestHarness(getHarness);
				mock = createTrackedServer(request => {
					if (request.path === "/status") {
						return createStatusResponse({ macAddress: MAC_A });
					}
					if (request.path === "/temperature-calibration-offset") {
						return createCalibrationResponse(2);
					}
					if (request.path === "/control-status") {
						if (delayNextControlStatus) {
							delayNextControlStatus = false;
							return {
								...createControlStatusResponse({
									set_temperature: reportedSetTemperature,
								}),
								delayMs: 900,
							};
						}

						return createControlStatusResponse({
							set_temperature: reportedSetTemperature,
						});
					}
					if (request.path === "/set-temperature") {
						reportedSetTemperature = (request.body as { value: number }).value;

						if (delayNextSetTemperature) {
							delayNextSetTemperature = false;
							return { body: { status: "ok" }, delayMs: 2500 };
						}

						return { body: { status: "ok" } };
					}
					return { statusCode: 404, body: { status: "error" } };
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Mutex test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.set_temperature"),
					state => state.val === 22,
				);
			});

			after(async () => closeTestServer(server));

			it("queues a normal write behind an already running API request", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);
				delayNextControlStatus = true;
				await waitForPollingRequests(mock, "/control-status", 4);

				const writeCount = mock.countRequests("POST", "/set-temperature");
				const writePromise = mock.waitForRequest("POST", "/set-temperature", mock.requests.length);
				await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
					val: 23,
					ack: false,
				});
				await new Promise(resolve => setTimeout(resolve, 150));
				assert.strictEqual(
					mock.countRequests("POST", "/set-temperature"),
					writeCount,
					"Write request started while the previous API request was still running.",
				);
				const writeRequest = await writePromise;
				assert.deepStrictEqual(writeRequest.body, { type: "Normal", value: 23 });
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.set_temperature"),
					state => state.ack === true && state.val === 23,
				);
			});

			it("limits the number of pending state changes per device", async function (this: Mocha.Context) {
				this.timeout(25000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.set_temperature");
				const writeCount = mock.countRequests("POST", "/set-temperature");

				// Hold the first write request to build up the pending queue.
				delayNextSetTemperature = true;

				const firstWritePromise = mock.waitForRequest("POST", "/set-temperature", mock.requests.length);
				await harness.states.setStateAsync(stateId, { val: 24, ack: false });

				const firstWrite = await firstWritePromise;
				assert.deepStrictEqual(firstWrite.body, { type: "Normal", value: 24 });

				// Queue nine additional writes: ten handlers in total.
				for (let value = 25; value <= 33; value++) {
					await harness.states.setStateAsync(stateId, { val: value, ack: false });
				}

				// The eleventh write must be rejected.
				await harness.states.setStateAsync(stateId, { val: 34, ack: false });

				const overflowWarning = /Rejecting write to .*: too many pending state changes/;
				const warningDeadline = Date.now() + 2000;

				while (!harness.hasLog(overflowWarning, "warn") && Date.now() < warningDeadline) {
					await new Promise(resolve => setTimeout(resolve, 25));
				}

				assert.ok(
					harness.hasLog(overflowWarning, "warn"),
					"Exceeding the pending state-change limit must generate a warning.",
				);

				// All ten accepted writes must complete.
				await waitForState(harness, stateId, state => state.ack === true && state.val === 33, 15000);

				assert.strictEqual(
					mock.countRequests("POST", "/set-temperature"),
					writeCount + 10,
					"Exactly ten writes must reach the Mill API; the eleventh must be rejected.",
				);

				// Allow the remaining post-write API updates to finish.
				await new Promise(resolve => setTimeout(resolve, 250));

				// The queue must accept new writes again after draining.
				const recoveryWritePromise = mock.waitForRequest("POST", "/set-temperature", mock.requests.length);

				await harness.states.setStateAsync(stateId, { val: 35, ack: false });

				const recoveryWrite = await recoveryWritePromise;
				assert.deepStrictEqual(recoveryWrite.body, { type: "Normal", value: 35 });

				await waitForState(harness, stateId, state => state.ack === true && state.val === 35);
			});
		});

		suite("11 - Polling is skipped while a write request is running", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			let setTemperature = 22;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("11 - Polling is skipped while a write request is running");
				const harness = getTestHarness(getHarness);

				mock = createTrackedServer(request => {
					const body = isRecord(request.body) ? request.body : {};

					switch (request.path) {
						case "/status":
							return createStatusResponse({ macAddress: MAC_A });

						case "/control-status":
							return createControlStatusResponse({
								set_temperature: setTemperature,
							});

						case "/temperature-calibration-offset":
							return createCalibrationResponse(2);

						case "/child-lock":
						case "/commercial-lock":
							return { body: { status: "ok", value: false } };

						case "/open-window":
							return {
								body: {
									status: "ok",
									enabled: true,
									drop_temperature_threshold: 5,
									drop_time_range: 900,
									increase_temperature_threshold: 3,
									increase_time_range: 900,
									max_time: 3600,
								},
							};

						case "/timezone-offset":
							return { body: { status: "ok", timezone_offset: 60 } };

						case "/set-temperature":
							if (request.method === "POST") {
								if (typeof body.value === "number") {
									setTemperature = body.value;
								}

								// Only the actual write is delayed.
								return { delayMs: 7000, body: { status: "ok" } };
							}

							// GET requests read the Comfort and Sleep presets.
							return { body: { status: "ok", value: 22 } };

						default:
							return { statusCode: 404, body: { status: "error" } };
					}
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Polling priority", port)], {
					apiTimeout: 10,
					pollInterval1: 11,
					pollInterval2: 60,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.set_temperature"),
					state => state.val === 22,
				);
			});

			after(async () => closeTestServer(server));

			it("does not start a skippable poll while a POST owns the API mutex", async function (this: Mocha.Context) {
				this.timeout(20000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "control-status.set_temperature");

				await new Promise(resolve => setTimeout(resolve, 6000));

				const controlCount = mock.countRequests("GET", "/control-status");
				const writePromise = mock.waitForRequest("POST", "/set-temperature", mock.requests.length);

				await harness.states.setStateAsync(stateId, {
					val: 23,
					ack: false,
				});

				await writePromise;

				// The next fast poll is due while the delayed write still holds the mutex.
				await new Promise(resolve => setTimeout(resolve, 5500));

				assert.strictEqual(
					mock.countRequests("GET", "/control-status"),
					controlCount,
					"Fast polling was not skipped while the write request was running.",
				);

				await new Promise(resolve => setTimeout(resolve, 700));

				assert.strictEqual(mock.countRequests("POST", "/set-temperature"), 1);

				// Wait for the delayed POST and its follow-up update to complete.
				await waitForState(harness, stateId, state => state.ack === true && state.val === 23, 10000);
			});
		});

		suite("12 - MAC replacement preserves the old tree", getHarness => {
			let server: http.Server | undefined;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("12 - MAC replacement preserves the old tree");
				const harness = getTestHarness(getHarness);
				const mock = createDeviceMock({ macAddress: MAC_A, modelName: "generic" });
				server = mock.server;
				const port = await startTestServer(server);
				await seedDeviceTree(harness, MAC_OLD, {
					host: `127.0.0.1:${port}`,
					name: "Replaced heater",
					connected: true,
					operationKey: "old-device-history",
				});
				await configureHarness(harness, [deviceConfig("Replacement device", port)]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(harness, deviceState(MAC_A, "status.mac_address"), state => state.val === MAC_A);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			after(async () => closeTestServer(server));

			it("creates the new tree and keeps the previous tree offline with its values", async () => {
				const harness = getTestHarness(getHarness);
				assert.ok(await harness.objects.getObjectAsync(deviceRoot(MAC_A)));
				const oldDeviceObject = await harness.objects.getObjectAsync(deviceRoot(MAC_OLD));
				assert.ok(oldDeviceObject);
				assert.strictEqual(oldDeviceObject.native.host, "");
				assert.ok(oldDeviceObject.native.retiredAt > 0);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "info.connection"))).val,
					false,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "status.operation_key"))).val,
					"old-device-history",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "status.operation_key"))).val,
					"test-operation",
					"The new MAC tree must receive its own API values.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					true,
				);
			});
		});

		suite("13 - Known MAC with changed IP and name", getHarness => {
			let server: http.Server | undefined;
			let port: number;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("13 - Known MAC with changed IP and name");
				const harness = getTestHarness(getHarness);
				await seedDeviceTree(harness, MAC_A, {
					host: "old-room-heater.test",
					name: "Old room name",
					operationKey: "keep-existing-operation-key",
				});
				const mock = createDeviceMock({
					// MAC normalization must reuse the existing lowercase tree.
					macAddress: MAC_A.toUpperCase(),
					modelName: "generic",
					omitOperationKey: true,
				});
				server = mock.server;
				port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("New room name", port)]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "info.host"),
					state => state.val === `127.0.0.1:${port}`,
				);
				await waitForState(harness, deviceState(MAC_A, "info.name"), state => state.val === "New room name");
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			after(async () => closeTestServer(server));

			it("reuses the same tree, updates host/name and preserves existing values", async () => {
				const harness = getTestHarness(getHarness);
				const object = await harness.objects.getObjectAsync(deviceRoot(MAC_A));
				assert.strictEqual(object!.common.name, "New room name");
				assert.strictEqual(object!.native.host, `127.0.0.1:${port}`);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "status.operation_key"))).val,
					"keep-existing-operation-key",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.name"))).val,
					"New room name",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					true,
				);
			});
		});

		suite("14 - Duplicate MAC on two configured IP addresses", getHarness => {
			let serverA: http.Server | undefined;
			let serverB: http.Server | undefined;
			let mockA: TrackedServer;
			let mockB: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("14 - Duplicate MAC on two configured IP addresses");
				const harness = getTestHarness(getHarness);
				mockA = createDeviceMock({ macAddress: MAC_A, modelName: "generic", customName: "First host" });
				mockB = createDeviceMock({
					macAddress: MAC_A.toUpperCase(),
					modelName: "generic",
					customName: "Second host",
				});
				serverA = mockA.server;
				serverB = mockB.server;
				const [portA, portB] = await Promise.all([startTestServer(serverA), startTestServer(serverB)]);
				await configureHarness(harness, [
					deviceConfig("First configured device", portA),
					deviceConfig("Second configured device", portB),
				]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					{ level: "error", message: "already assigned to another configured device" },
				]);
				await mockA.waitForRequest("GET", "/status", 0);
				await mockB.waitForRequest("GET", "/status", 0);
				await waitForState(harness, deviceState(MAC_A, "status.mac_address"), state => state.val === MAC_A);
				await waitForState(harness, `${INSTANCE}.info.connection`, state => state.val === true);
			});

			after(async () => Promise.all([closeTestServer(serverA), closeTestServer(serverB)]));

			it("keeps one owner for the MAC and does not let the second IP overwrite it", async () => {
				const harness = getTestHarness(getHarness);
				const root = await harness.objects.getObjectAsync(deviceRoot(MAC_A));
				assert.ok(root, "The first identified device tree must exist.");
				const configuredHost = root.native.host;
				assert.ok(
					configuredHost === getTestServerHost(serverA) || configuredHost === getTestServerHost(serverB),
					"The MAC tree must retain exactly one of the configured hosts.",
				);
				assert.strictEqual(
					root.common.name,
					configuredHost === getTestServerHost(serverA)
						? "First configured device"
						: "Second configured device",
					"The duplicate IP must not overwrite the name of the MAC tree owner.",
				);
				assert.strictEqual(
					await harness.objects.getObjectAsync(deviceRoot(MAC_B)),
					null,
					"No second tree may be created for the duplicate MAC.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(`${INSTANCE}.info.connection`)).val,
					true,
					"The aggregate instance connection must be true while at least one configured device is connected.",
				);
				assert.ok(mockA.countRequests("GET", "/status") > 0);
				assert.ok(mockB.countRequests("GET", "/status") > 0);
				assert.ok(
					harness.hasLog(/MAC address .*already assigned/, "error"),
					"The duplicate MAC must be recorded as an error.",
				);
				assert.strictEqual(
					mockA.countRequests("GET", "/control-status") + mockB.countRequests("GET", "/control-status"),
					1,
					"Only the device instance owning the MAC may continue polling.",
				);
			});
		});

		suite("15 - Duplicate configured host is ignored", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("15 - Duplicate configured host is ignored");
				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({ macAddress: MAC_A, modelName: "generic" });
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [
					deviceConfig("First entry", port),
					deviceConfig("Duplicate entry", port),
				]);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(harness, deviceState(MAC_A, "status.mac_address"), state => state.val === MAC_A);
				await waitForState(harness, `${INSTANCE}.info.connection`, state => state.val === true);
			});

			after(async () => closeTestServer(server));

			it("creates only one device instance for the same configured host", async () => {
				const harness = getTestHarness(getHarness);
				const deviceObjects = await harness.objects.getObjectViewAsync("system", "channel", {
					startkey: `${INSTANCE}.`,
					endkey: `${INSTANCE}.\u9999`,
				});
				const deviceInstances = deviceObjects.rows.filter(
					(row: { id: string }) => row.id.split(".").length === 3,
				);

				assert.strictEqual(deviceInstances.length, 1, "Only one device instance must be created.");
				assert.ok(await harness.objects.getObjectAsync(deviceRoot(MAC_A)));
				assert.strictEqual((await harness.states.getStateAsync(`${INSTANCE}.info.connection`)).val, true);
			});
		});

		suite("16 - Missing or invalid MAC address", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			let reportedMac: string | undefined;

			before(async function (this: Mocha.Context) {
				this.timeout(15000);
				logSuiteStart("16 - Missing or invalid MAC address");
				const harness = getTestHarness(getHarness);
				reportedMac = undefined;
				mock = createTrackedServer(request => {
					if (request.path === "/status") {
						const body: Record<string, unknown> = {
							status: "ok",
							name: "generic",
							custom_name: "Recovering heater",
							version: "1.2.3",
						};
						if (reportedMac !== undefined) {
							body.mac_address = reportedMac;
						}
						return { body };
					}
					if (request.path === "/temperature-calibration-offset") {
						return createCalibrationResponse(2);
					}
					if (request.path === "/control-status") {
						return createControlStatusResponse();
					}
					return { statusCode: 404, body: { status: "error" } };
				});
				server = mock.server;
				const port = await startTestServer(server);
				await seedDeviceTree(harness, MAC_OLD, {
					host: `127.0.0.1:${port}`,
					connected: true,
					operationKey: "preserve-without-mac",
				});
				await configureHarness(harness, [deviceConfig("MAC recovery", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await mock.waitForRequest("GET", "/status", 0);
				await waitForPollingRequests(mock, "/status", 4, 1, mock.requests.length);
				await waitForState(harness, deviceState(MAC_OLD, "info.connection"), state => state.val === false);
			});

			after(async () => closeTestServer(server));

			it("does not identify a device without a valid MAC and recovers when one is reported", async function (this: Mocha.Context) {
				this.timeout(45000);
				const harness = getTestHarness(getHarness);

				assert.strictEqual(await harness.objects.getObjectAsync(deviceRoot(MAC_A)), null);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "info.connection"))).val,
					false,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "status.operation_key"))).val,
					"preserve-without-mac",
				);

				// An invalid MAC must be rejected just like a missing MAC.
				reportedMac = "not-a-valid-mac";
				const invalidRequestIndex = mock.requests.length;
				await waitForPollingRequests(mock, "/status", 4, 2, invalidRequestIndex);

				// Wait for the next status poll to ensure the invalid response was processed.

				assert.strictEqual(await harness.objects.getObjectAsync(deviceRoot(MAC_A)), null);

				// A later valid response must allow normal identification and initialization.
				reportedMac = MAC_A;
				const validRequest = waitForPollingRequests(mock, "/status", 4);
				await validRequest;
				await waitForState(harness, deviceState(MAC_A, "status.mac_address"), state => state.val === MAC_A);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
				assert.ok(await harness.objects.getObjectAsync(deviceRoot(MAC_A)));
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					true,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "info.connection"))).val,
					false,
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "status.operation_key"))).val,
					"preserve-without-mac",
				);
				assert.strictEqual((await harness.states.getStateAsync("system.adapter.millheater.0.alive")).val, true);
			});
		});

		suite("17 - API shutdown", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("17 - API shutdown");
				const harness = getTestHarness(getHarness);
				mock = createTrackedServer(request => {
					if (request.path === "/status") {
						return createStatusResponse({ macAddress: MAC_A });
					}
					if (request.path === "/temperature-calibration-offset") {
						return createCalibrationResponse(2);
					}
					if (request.path === "/control-status") {
						return { ...createControlStatusResponse(), delayMs: 1200 };
					}
					if (request.path === "/set-temperature") {
						return { body: { status: "ok" } };
					}
					return { statusCode: 404, body: { status: "error" } };
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Shutdown test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.current_power"),
					state => state.val === 750,
				);
			});

			after(async () => closeTestServer(server));

			it("cancels API requests waiting for the mutex during shutdown", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);
				await waitForPollingRequests(mock, "/control-status", 4);
				const postCount = mock.countRequests("POST", "/set-temperature");
				await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
					val: 23,
					ack: false,
				});
				await new Promise(resolve => setTimeout(resolve, 100));
				assert.strictEqual(mock.countRequests("POST", "/set-temperature"), postCount);

				await harness.stopAdapter();
				assert.strictEqual(
					mock.countRequests("POST", "/set-temperature"),
					postCount,
					"The queued write must not run during shutdown.",
				);
			});
		});

		suite("18 - Fast update aborts when operation mode changes to Off", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			let operationMode = "Control individually";

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("18 - Fast update aborts when operation mode changes to Off");
				const harness = getTestHarness(getHarness);
				mock = createTrackedServer(request => {
					switch (request.path) {
						case "/status":
							return createStatusResponse({
								macAddress: MAC_A,
								modelName: "Mill Oil Heater",
							});
						case "/temperature-calibration-offset":
							return createCalibrationResponse(2);
						case "/control-status":
							return createControlStatusResponse({ operation_mode: operationMode });
						case "/oil-heater-power":
							return { body: { status: "ok", value: 40 } };
						default:
							return { statusCode: 404, body: { status: "error" } };
					}
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Oil heater", port, false)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				assert.strictEqual(mock.countRequests("GET", "/oil-heater-power"), 1);
			});

			after(async () => closeTestServer(server));

			it("aborts the current fast update and suspends polling when operation mode is Off", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);
				const nextControlStatusRequest = waitForPollingRequests(mock, "/control-status", 4);
				operationMode = "OFF";
				await nextControlStatusRequest;
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.operation_mode"),
					state => state.val === "Off",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "control-status.switched_on"))).val,
					true,
					"The test deliberately keeps switched_on true to verify that operation_mode controls polling.",
				);
				// The in-flight fast update must stop before requesting oil-specific data.
				await new Promise(resolve => setTimeout(resolve, 300));
				assert.strictEqual(
					mock.countRequests("GET", "/oil-heater-power"),
					1,
					"No additional model-specific request may run after operation mode Off was detected.",
				);
				// Polling is suspended as well; no further fast update should be scheduled.
				const stoppedControlStatusCount = mock.countRequests("GET", "/control-status");
				await new Promise(resolve => setTimeout(resolve, 4300));
				assert.strictEqual(
					mock.countRequests("GET", "/control-status"),
					stoppedControlStatusCount,
					"Fast polling must remain suspended while operation mode is Off.",
				);
			});
		});

		suite("19 - Polling continues when enabled while operation mode is Off", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("19 - Polling continues when enabled while operation mode is Off");
				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "Mill Oil Heater",
					operationMode: "OFF",
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Oil heater", port, true)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "settings.heating_level_percentage"),
					state => state.val === 40,
				);
			});

			after(async () => closeTestServer(server));

			it("continues model-specific polling when pollWhenOff is enabled", async function (this: Mocha.Context) {
				this.timeout(50000);
				const initialControlStatusCount = mock.countRequests("GET", "/control-status");
				const initialOilPowerCount = mock.countRequests("GET", "/oil-heater-power");
				assert.ok(initialControlStatusCount >= 1);
				assert.strictEqual(initialOilPowerCount, 1);

				await waitForPollingRequests(mock, "/control-status", 4);
				await waitForState(
					getTestHarness(getHarness),
					deviceState(MAC_A, "control-status.operation_mode"),
					state => state.val === "Off",
				);
				await waitForPollingRequests(mock, "/oil-heater-power", 4);
				assert.ok(
					mock.countRequests("GET", "/oil-heater-power") >= 2,
					"The model-specific endpoint must continue to be polled when pollWhenOff is enabled.",
				);
			});
		});

		suite("20 - Polling resumes when operation mode is switched on", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("20 - Polling resumes when operation mode is switched on");
				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "Mill Oil Heater",
					operationMode: "OFF",
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Oil heater", port, false)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 60,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.operation_mode"),
					state => state.val === "Off",
				);
				await mock.assertNoRequestAfter(
					async () => {
						await waitForState(
							harness,
							deviceState(MAC_A, "control-status.operation_mode"),
							state => state.val === "Off",
						);
					},
					"GET",
					"/oil-heater-power",
					300,
				);
			});

			after(async () => closeTestServer(server));

			it("restarts fast and model-specific polling after an ioBroker switch-on", async function (this: Mocha.Context) {
				this.timeout(70000);
				const harness = getTestHarness(getHarness);
				const controlStatusCount = mock.countRequests("GET", "/control-status");
				const requestIndex = mock.requests.length;
				const operationModeWrite = mock.waitForRequest("POST", "/operation-mode", requestIndex);

				await harness.states.setStateAsync(deviceState(MAC_A, "control-status.operation_mode"), {
					val: "Control individually",
					ack: false,
				});

				assert.deepStrictEqual((await operationModeWrite).body, { mode: "Control individually" });
				await waitForState(
					harness,
					deviceState(MAC_A, "control-status.operation_mode"),
					state => state.ack === true && state.val === "Control individually",
				);

				const [firstControlStatus] = await waitForPollingRequests(mock, "/control-status", 4, 1, requestIndex);
				const [firstOilPower] = await waitForPollingRequests(mock, "/oil-heater-power", 4, 1, requestIndex);
				const firstOilPowerIndex = mock.requests.indexOf(firstOilPower);
				await waitForPollingRequests(mock, "/oil-heater-power", 4, 1, firstOilPowerIndex + 1);

				assert.ok(
					mock.countRequests("GET", "/control-status") >= controlStatusCount + 2,
					"Fast polling must resume after operation mode leaves Off.",
				);
				assert.ok(firstControlStatus, "The immediate control-status update must run after switch-on.");
			});
		});

		suite("21 - MAC changes while the device is running", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			let reportedMac = MAC_A;
			let reportedOperationKey = "initial-device-a";
			let reportedSetTemperature = 22;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("21 - MAC changes while the device is running");
				const harness = getTestHarness(getHarness);
				mock = createTrackedServer(request => {
					switch (request.path) {
						case "/status":
							return createStatusResponse({
								macAddress: reportedMac,
								modelName: "generic",
								operationKey: reportedOperationKey,
							});
						case "/control-status": {
							const response = createControlStatusResponse();
							if (isRecord(response.body)) {
								response.body.set_temperature = reportedSetTemperature;
							}
							return response;
						}
						case "/temperature-calibration-offset":
							return createCalibrationResponse(2);
						case "/set-temperature":
							reportedSetTemperature = (request.body as { value: number }).value;
							return { body: { status: "ok" } };
						default:
							return { statusCode: 404, body: { status: "error" } };
					}
				});
				server = mock.server;
				const port = await startTestServer(server);
				await configureHarness(harness, [deviceConfig("Changing MAC device", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);
				await waitForState(
					harness,
					deviceState(MAC_A, "status.operation_key"),
					state => state.val === "initial-device-a",
				);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			after(async () => closeTestServer(server));

			it("creates a new tree, retires the old tree, and reuses a known tree on a later MAC change", async function (this: Mocha.Context) {
				this.timeout(75000);
				const harness = getTestHarness(getHarness);

				let statusRequestIndex = mock.requests.length;
				reportedMac = MAC_B;
				reportedOperationKey = "device-b";
				await waitForPollingRequests(mock, "/status", 7, 1, statusRequestIndex);
				await waitForState(
					harness,
					deviceState(MAC_B, "status.operation_key"),
					state => state.val === "device-b",
				);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === false);

				await waitForState(harness, deviceState(MAC_B, "info.connection"), state => state.val === true);

				assert.ok(await harness.objects.getObjectAsync(deviceRoot(MAC_A)));
				assert.ok(await harness.objects.getObjectAsync(deviceRoot(MAC_B)));
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					false,
					"The previous MAC tree must be marked offline.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "status.operation_key"))).val,
					"initial-device-a",
					"The previous MAC tree must retain its historical values.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "info.connection"))).val,
					true,
				);

				await mock.assertNoRequestAfter(
					async () => {
						await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
							val: 23,
							ack: false,
						});
					},
					"POST",
					"/set-temperature",
				);

				const writeToB = mock.waitForRequest("POST", "/set-temperature", mock.requests.length);
				await harness.states.setStateAsync(deviceState(MAC_B, "control-status.set_temperature"), {
					val: 24,
					ack: false,
				});
				assert.deepStrictEqual((await writeToB).body, { type: "Normal", value: 24 });
				await waitForState(
					harness,
					deviceState(MAC_B, "control-status.set_temperature"),
					state => state.ack === true && state.val === 24,
				);

				statusRequestIndex = mock.requests.length;
				reportedMac = MAC_A;
				reportedOperationKey = "returned-device-a";
				await waitForPollingRequests(mock, "/status", 7, 1, statusRequestIndex);
				await waitForState(
					harness,
					deviceState(MAC_A, "status.operation_key"),
					state => state.val === "returned-device-a",
				);
				await waitForState(harness, deviceState(MAC_B, "info.connection"), state => state.val === false);

				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "info.connection"))).val,
					false,
					"The MAC_B tree must be marked offline after the device returns to MAC_A.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "info.connection"))).val,
					true,
					"The previously known MAC_A tree must become active again.",
				);
				const returnedDeviceA = await harness.objects.getObjectAsync(deviceRoot(MAC_A));
				const retiredDeviceB = await harness.objects.getObjectAsync(deviceRoot(MAC_B));
				assert.ok(returnedDeviceA);
				assert.ok(retiredDeviceB);
				assert.strictEqual(returnedDeviceA.native.retiredAt, 0);
				assert.ok(returnedDeviceA.native.host);
				assert.ok(retiredDeviceB.native.retiredAt > 0);
				assert.strictEqual(retiredDeviceB.native.host, "");

				const writesBeforeRetiredB = mock.countRequests("POST", "/set-temperature");
				await mock.assertNoRequestAfter(
					async () => {
						await harness.states.setStateAsync(deviceState(MAC_B, "control-status.set_temperature"), {
							val: 25,
							ack: false,
						});
					},
					"POST",
					"/set-temperature",
				);
				assert.strictEqual(mock.countRequests("POST", "/set-temperature"), writesBeforeRetiredB);

				const writeToA = mock.waitForRequest("POST", "/set-temperature", mock.requests.length);
				await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
					val: 26,
					ack: false,
				});
				assert.deepStrictEqual((await writeToA).body, { type: "Normal", value: 26 });
			});
		});

		suite("22 - MAC changes to an address owned by another configured device", getHarness => {
			let serverA: http.Server | undefined;
			let serverB: http.Server | undefined;
			let mockA: TrackedServer;
			let mockB: TrackedServer;
			let reportedMacA = MAC_A;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("22 - MAC changes to an address owned by another configured device");
				const harness = getTestHarness(getHarness);
				mockA = createTrackedServer(request => {
					if (request.path === "/status") {
						return createStatusResponse({
							macAddress: reportedMacA,
							modelName: "generic",
							operationKey: "device-a",
						});
					}
					if (request.path === "/control-status") {
						return createControlStatusResponse({ current_power: 410 });
					}
					if (request.path === "/temperature-calibration-offset") {
						return createCalibrationResponse(2);
					}
					if (request.path === "/set-temperature") {
						return { body: { status: "ok" } };
					}
					return { statusCode: 404, body: { status: "error" } };
				});
				mockB = createTrackedServer(request => {
					if (request.path === "/status") {
						return createStatusResponse({
							macAddress: MAC_B,
							modelName: "generic",
							operationKey: "device-b",
						});
					}
					if (request.path === "/control-status") {
						return createControlStatusResponse({ current_power: 820 });
					}
					if (request.path === "/temperature-calibration-offset") {
						return createCalibrationResponse(2);
					}
					if (request.path === "/set-temperature") {
						return { body: { status: "ok" } };
					}
					return { statusCode: 404, body: { status: "error" } };
				});
				serverA = mockA.server;
				serverB = mockB.server;
				const [portA, portB] = await Promise.all([startTestServer(serverA), startTestServer(serverB)]);
				await configureHarness(harness, [deviceConfig("Device A", portA), deviceConfig("Device B", portB)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					{ level: "info", message: `(${deviceId(MAC_B)}) initialized at ` },
				]);
				await waitForState(
					harness,
					deviceState(MAC_A, "status.operation_key"),
					state => state.val === "device-a",
				);
				await waitForState(
					harness,
					deviceState(MAC_B, "status.operation_key"),
					state => state.val === "device-b",
				);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
				await waitForState(harness, deviceState(MAC_B, "info.connection"), state => state.val === true);
			});

			after(async () => Promise.all([closeTestServer(serverA), closeTestServer(serverB)]));

			it("disables the changing device without taking the existing MAC owner offline", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);
				const statusRequestIndexA = mockA.requests.length;
				reportedMacA = MAC_B;
				await waitForPollingRequests(mockA, "/status", 7, 1, statusRequestIndexA);

				await waitForState(harness, deviceState(MAC_A, "info.unreachable"), state => state.val === true);
				await waitForState(harness, deviceState(MAC_B, "info.unreachable"), state => state.val === false);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === false);
				await waitForState(harness, `${INSTANCE}.info.connection`, state => state.val === true);

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "info.connection"))).val,
					true,
					"The device that already owns MAC_B must remain connected.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "status.operation_key"))).val,
					"device-a",
					"The rejected MAC response must not overwrite the old device tree.",
				);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "status.operation_key"))).val,
					"device-b",
					"The existing MAC_B owner must retain its own API data.",
				);
				assert.ok(
					harness.hasLog(/MAC address .*already assigned/, "error"),
					"The duplicate MAC must be reported as an error.",
				);

				await mockA.assertNoRequestAfter(
					async () => {
						await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
							val: 23,
							ack: false,
						});
					},
					"POST",
					"/set-temperature",
				);

				const writeToB = mockB.waitForRequest("POST", "/set-temperature", mockB.requests.length);
				await harness.states.setStateAsync(deviceState(MAC_B, "control-status.set_temperature"), {
					val: 24,
					ack: false,
				});
				assert.deepStrictEqual((await writeToB).body, { type: "Normal", value: 24 });

				const controlStatusCountA = mockA.countRequests("GET", "/control-status");
				const controlStatusCountB = mockB.countRequests("GET", "/control-status");
				await new Promise(resolve => setTimeout(resolve, 4300));
				assert.strictEqual(
					mockA.countRequests("GET", "/control-status"),
					controlStatusCountA,
					"The device that reported a duplicate MAC must stop polling.",
				);
				assert.ok(
					mockB.countRequests("GET", "/control-status") > controlStatusCountB,
					"The device that already owns MAC_B must continue polling.",
				);
			});
		});

		suite("23 - Total device tree limit", getHarness => {
			let server: http.Server | undefined;
			let historicalMacs: string[];
			let protectedMac: string;
			let protectedHost: string;
			let deviceHost: string;
			let unknownHistoricalMac: string;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("23 - Total device tree limit");

				const harness = getTestHarness(getHarness);

				historicalMacs = Array.from({ length: 84 }, (_, index) => {
					const suffix = (index + 1).toString(16).padStart(4, "0");
					return `02:00:00:00:${suffix.slice(0, 2)}:${suffix.slice(2)}`;
				});

				protectedMac = "02:00:00:00:FF:FF";
				protectedHost = "mill-heater.invalid";

				// Create the server for the new device.
				const mock = createDeviceMock({ macAddress: MAC_A, modelName: "generic" });
				server = mock.server;

				const port = await startTestServer(mock.server);
				deviceHost = `127.0.0.1:${port}`;

				// Historical trees belonging to a removed configuration.
				const orphanHost = "192.0.2.200";

				// Seed the active/offline configured device tree.
				await seedDeviceTree(harness, protectedMac, {
					host: `${protectedHost.toUpperCase()}:80`,
					ownerHost: protectedHost,
					retiredAt: 0,
					connected: false,
				});

				// Seed historical trees belonging to different owners.
				for (let index = 0; index < historicalMacs.length; index++) {
					const ownerHost =
						index === 0 ? orphanHost : index <= 41 ? `${protectedHost.toUpperCase()}:80` : deviceHost;

					await seedDeviceTree(harness, historicalMacs[index], {
						host: "",
						ownerHost,
						retiredAt: index + 1,
						operationKey: `historical-${index + 1}`,
					});
				}

				// Legacy tree without a trustworthy owner.
				unknownHistoricalMac = "02:00:00:00:FE:FE";

				await seedDeviceTree(harness, unknownHistoricalMac, {
					host: "",
					retiredAt: 1000,
				});

				// Start the adapter with both configured devices.
				await configureHarness(harness, [
					deviceConfig("New device", port),
					{ userDefinedName: "Protected offline device", host: protectedHost, pollWhenOff: true },
					{
						userDefinedName: "Duplicate default-port endpoint",
						host: `${protectedHost.toUpperCase()}:80`,
						pollWhenOff: true,
					},
				]);

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{
						level: "warn",
						message: `Ignoring duplicate Mill device host: ${protectedHost.toUpperCase()}:80.`,
					},
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
				]);

				await waitForState(
					harness,
					deviceState(MAC_A, "status.operation_key"),
					state => state.val === "test-operation",
				);

				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			after(async () => closeTestServer(server));

			it("cleans up only eligible historical trees while preserving other device history", async () => {
				const harness = getTestHarness(getHarness);

				// Trees belonging to removed configurations.
				const orphanTree = await harness.objects.getObjectAsync(deviceRoot(historicalMacs[0]));
				const deletedState = await harness.objects.getObjectAsync(
					deviceState(historicalMacs[0], "status.operation_key"),
				);

				// History belonging to another configured device.
				const oldestOtherDeviceTree = await harness.objects.getObjectAsync(deviceRoot(historicalMacs[1]));

				// History belonging to the newly identified device's own host.
				const oldestOwnTree = await harness.objects.getObjectAsync(deviceRoot(historicalMacs[42]));
				const secondOwnTree = await harness.objects.getObjectAsync(deviceRoot(historicalMacs[43]));
				const thirdOwnTree = await harness.objects.getObjectAsync(deviceRoot(historicalMacs[44]));

				// Legacy tree without owner information.
				const unknownTree = await harness.objects.getObjectAsync(deviceRoot(unknownHistoricalMac));

				// Newly created device and protected configured device.
				const newDeviceTree = await harness.objects.getObjectAsync(deviceRoot(MAC_A));
				const protectedTree = await harness.objects.getObjectAsync(deviceRoot(protectedMac));

				// Removed configurations are cleaned up during startup.
				assert.strictEqual(orphanTree, null, "Startup must remove history of removed configurations.");

				assert.strictEqual(
					deletedState,
					null,
					"Removing a historical device tree must also remove its child states.",
				);

				// Other configured devices must remain untouched.
				assert.ok(oldestOtherDeviceTree, "History belonging to another configured device must be preserved.");

				assert.ok(
					protectedTree,
					"The historical and active tree of another configured device must be preserved.",
				);

				assert.strictEqual(
					protectedTree.native.host,
					`${protectedHost.toUpperCase()}:80`,
					"The configured endpoint must match a historical host with the explicit default port without rewriting it.",
				);
				assert.strictEqual(
					protectedTree.native.ownerHost,
					protectedHost,
					"The protected device must retain its original owner representation.",
				);
				assert.strictEqual(
					protectedTree.native.retiredAt,
					0,
					"The protected device must not be retired when its host matches the configured endpoint.",
				);

				// Only the oldest historical trees of the new device's own host may be removed.
				assert.strictEqual(oldestOwnTree, null, "The oldest history of the new device's owner may be removed.");

				assert.strictEqual(
					secondOwnTree,
					null,
					"The second oldest history of the new device's owner may be removed.",
				);

				assert.ok(thirdOwnTree, "Newer history of the same owner must be retained.");

				// Unknown legacy trees must never be deleted automatically.
				assert.ok(unknownTree, "Legacy trees without owner information must be preserved.");

				// The new device must be created successfully.
				assert.ok(newDeviceTree, "The newly identified device tree must be created.");

				assert.strictEqual(
					newDeviceTree.native.ownerHost,
					deviceHost,
					"The new device tree must retain its configured host as owner.",
				);

				assert.strictEqual(
					newDeviceTree.native.retiredAt,
					0,
					"The new device tree must not be marked as retired.",
				);
			});
		});

		suite("24 - Configured device limit", getHarness => {
			before(async function (this: Mocha.Context) {
				this.timeout(15000);
				logSuiteStart("24 - Configured device limit");
				const harness = getTestHarness(getHarness);
				const devices = Array.from({ length: 85 }, (_, index) => ({
					userDefinedName: `Device ${index + 1}`,
					host: `192.0.2.${index + 1}`,
					pollWhenOff: true,
				}));
				await configureHarness(harness, devices);
				await harness.startAdapterAndWait().catch(() => undefined);
			});

			it("rejects more than 84 configured devices", () => {
				const harness = getTestHarness(getHarness);
				assert.ok(
					harness.hasLog(/A maximum of 84 Mill devices can be configured/, "error"),
					"The adapter must reject a configuration with more than 84 devices.",
				);
			});
		});
		suite("25 - Commercial lock", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("25 - Commercial lock");

				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					commercialLock: true,
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Commercial lock test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForState(
					harness,
					deviceState(MAC_A, "settings.commercial_lock"),
					state => state.ack === true && state.val === true,
				);
			});

			after(async () => closeTestServer(server));

			it("reads, polls and writes the commercial lock", async function (this: Mocha.Context) {
				this.timeout(40000);

				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "settings.commercial_lock");
				const endpoint = "/commercial-lock";

				// Verify the state object definition.
				const stateObject = await harness.objects.getObjectAsync(stateId);

				assert.ok(stateObject);
				assert.strictEqual(stateObject.common.type, "boolean");
				assert.strictEqual(stateObject.common.role, "switch.setting");
				assert.strictEqual(stateObject.common.read, true);
				assert.strictEqual(stateObject.common.write, true);

				// Verify initial API read.
				const initialGetCount = mock.countRequests("GET", endpoint);

				assert.ok(initialGetCount > 0, "Commercial lock must be read during initialization.");
				assert.strictEqual((await harness.states.getStateAsync(stateId)).val, true);

				// Verify that the slow polling performs another GET request.
				const slowPollRequest = waitForPollingRequests(mock, endpoint, 7);

				await slowPollRequest;

				assert.ok(
					mock.countRequests("GET", endpoint) > initialGetCount,
					"Commercial lock must be read again during slow polling.",
				);

				// Verify both possible values can be written.
				for (const value of [false, true]) {
					const requestPromise = mock.waitForRequest("POST", endpoint, mock.requests.length);

					await harness.states.setStateAsync(stateId, {
						val: value,
						ack: false,
					});

					const request = await requestPromise;

					assert.deepStrictEqual(request.body, { value });

					await waitForState(harness, stateId, state => state.ack === true && state.val === value);
				}

				// Verify that invalid data types are rejected.
				const writesBeforeInvalid = mock.countRequests("POST", endpoint);

				await mock.assertNoRequestAfter(
					async () => {
						await harness.states.setStateAsync(stateId, {
							val: "true",
							ack: false,
						});
					},
					"POST",
					endpoint,
				);

				assert.strictEqual(
					mock.countRequests("POST", endpoint),
					writesBeforeInvalid,
					"Invalid values must not be sent to the Mill API.",
				);
			});
		});
		suite("26 - Child lock", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("26 - Child lock");

				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					childLock: true,
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Child lock test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForState(
					harness,
					deviceState(MAC_A, "settings.child_lock"),
					state => state.ack === true && state.val === true,
				);
			});

			after(async () => closeTestServer(server));

			it("reads, polls and writes the child lock", async function (this: Mocha.Context) {
				this.timeout(40000);

				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "settings.child_lock");
				const endpoint = "/child-lock";

				// Verify the state object definition.
				const stateObject = await harness.objects.getObjectAsync(stateId);

				assert.ok(stateObject);
				assert.strictEqual(stateObject.common.type, "boolean");
				assert.strictEqual(stateObject.common.role, "switch.setting");
				assert.strictEqual(stateObject.common.read, true);
				assert.strictEqual(stateObject.common.write, true);

				// Verify initial API read.
				const initialGetCount = mock.countRequests("GET", endpoint);

				assert.ok(initialGetCount > 0, "Child lock must be read during initialization.");
				assert.strictEqual((await harness.states.getStateAsync(stateId)).val, true);

				// Verify that the slow polling performs another GET request.
				const slowPollRequest = waitForPollingRequests(mock, endpoint, 7);

				await slowPollRequest;

				assert.ok(
					mock.countRequests("GET", endpoint) > initialGetCount,
					"Child lock must be read again during slow polling.",
				);

				// Verify both possible values can be written.
				for (const value of [false, true]) {
					const requestPromise = mock.waitForRequest("POST", endpoint, mock.requests.length);

					await harness.states.setStateAsync(stateId, {
						val: value,
						ack: false,
					});

					const request = await requestPromise;

					assert.deepStrictEqual(request.body, { value });

					await waitForState(harness, stateId, state => state.ack === true && state.val === value);
				}

				// Verify that invalid data types are rejected.
				const writesBeforeInvalid = mock.countRequests("POST", endpoint);

				await mock.assertNoRequestAfter(
					async () => {
						await harness.states.setStateAsync(stateId, {
							val: "true",
							ack: false,
						});
					},
					"POST",
					endpoint,
				);

				assert.strictEqual(
					mock.countRequests("POST", endpoint),
					writesBeforeInvalid,
					"Invalid values must not be sent to the Mill API.",
				);
			});
		});
		suite("27 - Open window", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const failPostPaths: string[] = [];

			const initialSettings = {
				enabled: true,
				drop_temperature_threshold: 5,
				drop_time_range: 900,
				increase_temperature_threshold: 3,
				increase_time_range: 900,
				max_time: 3600,
			};

			before(async function (this: Mocha.Context) {
				this.timeout(40000);
				logSuiteStart("27 - Open window");

				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					failPostPaths,
					macAddress: MAC_A,
					modelName: "generic",
					openWindow: {
						enabled: initialSettings.enabled,
						dropTemperatureThreshold: initialSettings.drop_temperature_threshold,
						dropTimeRange: initialSettings.drop_time_range,
						increaseTemperatureThreshold: initialSettings.increase_temperature_threshold,
						increaseTimeRange: initialSettings.increase_time_range,
						maxTime: initialSettings.max_time,
					},
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Open window test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForStates(harness, [
					deviceState(MAC_A, "settings.open_window.enabled"),
					deviceState(MAC_A, "settings.open_window.drop_temperature_threshold"),
					deviceState(MAC_A, "settings.open_window.drop_time_range"),
					deviceState(MAC_A, "settings.open_window.increase_temperature_threshold"),
					deviceState(MAC_A, "settings.open_window.increase_time_range"),
					deviceState(MAC_A, "settings.open_window.max_time"),
				]);
			});

			after(async () => closeTestServer(server));

			it("reads, polls and writes the open window configuration", async function (this: Mocha.Context) {
				this.timeout(35000);

				const harness = getTestHarness(getHarness);
				const endpoint = "/open-window";

				const stateDefinitions = [
					{ id: "settings.open_window.enabled", type: "boolean", write: true },
					{ id: "settings.open_window.drop_temperature_threshold", type: "number", write: true },
					{ id: "settings.open_window.drop_time_range", type: "number", write: true },
					{ id: "settings.open_window.increase_temperature_threshold", type: "number", write: true },
					{ id: "settings.open_window.increase_time_range", type: "number", write: true },
					{ id: "settings.open_window.max_time", type: "number", write: true },
					{ id: "control-status.open_window_active_now", type: "string", write: false },
				];

				// Verify the nested channel.
				assert.ok(await harness.objects.getObjectAsync(deviceState(MAC_A, "settings.open_window")));

				// Verify all state object definitions.
				for (const definition of stateDefinitions) {
					const object = await harness.objects.getObjectAsync(deviceState(MAC_A, definition.id));

					assert.ok(object, `${definition.id} must exist.`);
					assert.strictEqual(object.common.type, definition.type);
					assert.strictEqual(object.common.read, true);
					assert.strictEqual(object.common.write, definition.write);
				}

				// The existing string state must remain unchanged.
				const existingState = await harness.objects.getObjectAsync(
					deviceState(MAC_A, "control-status.open_window_active_now"),
				);
				assert.ok(existingState);
				assert.strictEqual(existingState.common.type, "string");

				// Verify initial API read.
				const initialGetCount = mock.countRequests("GET", endpoint);

				assert.ok(initialGetCount > 0, "Open window must be read during initialization.");

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "control-status.open_window_active_now")))
						.val,
					"Disabled not active now",
				);

				for (const [key, value] of Object.entries(initialSettings)) {
					assert.strictEqual(
						(await harness.states.getStateAsync(deviceState(MAC_A, `settings.open_window.${key}`))).val,
						value,
						`Unexpected initial value for ${key}.`,
					);
				}

				// Verify slow polling.
				await waitForPollingRequests(mock, endpoint, 7);

				assert.ok(
					mock.countRequests("GET", endpoint) > initialGetCount,
					"Open window must be read again during slow polling.",
				);

				// Change every parameter and verify that the complete
				// configuration is sent with every POST request.
				const expectedSettings: Record<string, boolean | number> = { ...initialSettings };

				const changes: Array<{
					key: keyof typeof initialSettings;
					value: boolean | number;
				}> = [
					{ key: "enabled", value: false },
					{ key: "enabled", value: true },
					{ key: "drop_temperature_threshold", value: 4.5 },
					{ key: "drop_time_range", value: 600 },
					{ key: "increase_temperature_threshold", value: 2 },
					{ key: "increase_time_range", value: 750.5 },
					{ key: "max_time", value: 3000.5 },
				];

				for (const change of changes) {
					const stateId = deviceState(MAC_A, `settings.open_window.${change.key}`);
					const requestPromise = mock.waitForRequest("POST", endpoint, mock.requests.length);

					await harness.states.setStateAsync(stateId, {
						val: change.value,
						ack: false,
					});

					const request = await requestPromise;

					expectedSettings[change.key] = change.value;

					assert.deepStrictEqual(
						request.body,
						expectedSettings,
						`Unexpected POST body after changing ${change.key}.`,
					);

					await waitForState(harness, stateId, state => state.ack === true && state.val === change.value);
				}

				// Integer parameters must reject decimal values.
				const invalidValues = [
					{ id: "settings.open_window.drop_time_range", value: 600.5 },
					{ id: "settings.open_window.increase_temperature_threshold", value: 2.5 },
				];

				for (const invalid of invalidValues) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(deviceState(MAC_A, invalid.id), {
								val: invalid.value,
								ack: false,
							});
						},
						"POST",
						endpoint,
					);
				}

				// Invalid data types must also be rejected.
				const invalidTypes = [
					{ id: "settings.open_window.enabled", value: "true" },
					{ id: "settings.open_window.drop_temperature_threshold", value: "5" },
					{ id: "settings.open_window.increase_time_range", value: "900" },
					{ id: "settings.open_window.max_time", value: "3600" },
				];

				for (const invalid of invalidTypes) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(deviceState(MAC_A, invalid.id), {
								val: invalid.value,
								ack: false,
							});
						},
						"POST",
						endpoint,
					);
				}

				assert.strictEqual(
					mock.countRequests("POST", endpoint),
					changes.length,
					"Only valid configuration changes must reach the Mill API.",
				);

				// A failed POST must release the mutex before re-reading the complete configuration.
				const stateId = deviceState(MAC_A, "settings.open_window.drop_temperature_threshold");
				const previousValue = expectedSettings.drop_temperature_threshold;
				const requestOffset = mock.requests.length;
				failPostPaths.push(endpoint);
				const writePromise = mock.waitForRequest("POST", endpoint, requestOffset);
				try {
					await harness.states.setStateAsync(stateId, { val: 6.5, ack: false });
					const writeRequest = await writePromise;
					await mock.waitForRequest("GET", endpoint, mock.requests.indexOf(writeRequest) + 1);
					await waitForState(harness, stateId, state => state.ack === true && state.val === previousValue);
				} finally {
					failPostPaths.splice(failPostPaths.indexOf(endpoint), 1);
				}
			});
		});
		suite("28 - Timezone offset", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const failPostPaths: string[] = [];

			before(async function (this: Mocha.Context) {
				this.timeout(40000);
				logSuiteStart("28 - Timezone offset");
				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					failPostPaths,
					macAddress: MAC_A,
					modelName: "generic",
					timezoneOffset: 60,
				});
				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Timezone test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForState(harness, deviceState(MAC_A, "system.timezone_offset"), state => state.val === 60);
				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			after(async () => closeTestServer(server));

			it("reads and writes the timezone offset and rejects invalid values", async function (this: Mocha.Context) {
				this.timeout(35000);
				logTestStart("reads and writes timezone offset");

				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "system.timezone_offset");

				// Initial GET response must be stored correctly.
				assert.strictEqual((await harness.states.getStateAsync(stateId)).val, 60);
				assert.ok(
					mock.countRequests("GET", "/timezone-offset") > 0,
					"The timezone offset must be read during initialization.",
				);

				// The slow polling cycle must read the value again.
				const readsBeforePolling = mock.countRequests("GET", "/timezone-offset");
				await waitForPollingRequests(mock, "/timezone-offset", 7);
				assert.ok(
					mock.countRequests("GET", "/timezone-offset") > readsBeforePolling,
					"The timezone offset must be read during slow polling.",
				);

				// Write a regular timezone offset.
				const writeOffset = mock.waitForRequest("POST", "/timezone-offset", mock.requests.length);
				await harness.states.setStateAsync(stateId, {
					val: 65,
					ack: false,
				});

				assert.deepStrictEqual((await writeOffset).body, {
					timezone_offset: 65,
				});

				await waitForState(harness, stateId, state => state.ack === true && state.val === 65);

				// Invalid values must not be sent to the API.
				for (const invalidValue of [721, -841, 60.5]) {
					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(stateId, {
								val: invalidValue,
								ack: false,
							});
						},
						"POST",
						"/timezone-offset",
					);

					assert.strictEqual(
						mock.countRequests("POST", "/timezone-offset"),
						1,
						`Invalid value ${invalidValue} must not trigger a POST.`,
					);
				}
			});

			it("restores the timezone offset after a failed POST", async function (this: Mocha.Context) {
				this.timeout(40000);
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(MAC_A, "system.timezone_offset");

				// An invalid write intentionally remains unacknowledged. Refresh from the API
				// before taking the previous value for this independent failed-write test.
				await waitForPollingRequests(mock, "/timezone-offset", 7);
				await waitForState(harness, stateId, state => state.ack === true && state.val === 65);

				const previousState = await harness.states.getStateAsync(stateId);
				assert.ok(previousState && typeof previousState.val === "number");
				const previousValue = previousState.val;
				const newValue = previousValue === 65 ? 70 : 65;
				const requestOffset = mock.requests.length;
				failPostPaths.push("/timezone-offset");
				const writePromise = mock.waitForRequest("POST", "/timezone-offset", requestOffset);

				try {
					await harness.states.setStateAsync(stateId, { val: newValue, ack: false });
					const writeRequest = await writePromise;
					assert.deepStrictEqual(writeRequest.body, { timezone_offset: newValue });
					await mock.waitForRequest("GET", "/timezone-offset", mock.requests.indexOf(writeRequest) + 1);
					await waitForState(harness, stateId, state => state.ack === true && state.val === previousValue);
				} finally {
					failPostPaths.splice(failPostPaths.indexOf("/timezone-offset"), 1);
				}
			});
		});
		suite("29 - PID parameters", getHarness => {
			let panelServer: http.Server | undefined;
			let genericServer: http.Server | undefined;
			let panelMock: TrackedServer;
			let genericMock: TrackedServer;
			const failPostPaths: string[] = [];

			const initialParameters = {
				kp: 70,
				ki: 0.02,
				kd: 4500,
				kd_filter_N: 60,
				windup_limit_percentage: 95,
			};

			let currentPidParameters = { ...initialParameters };

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("29 - PID parameters");
				const harness = getTestHarness(getHarness);

				panelMock = createDeviceMock({
					failPostPaths,
					macAddress: MAC_A,
					modelName: "Mill Panel Heater",
					customName: "PID panel",
					pidParameters: {
						kp: initialParameters.kp,
						ki: initialParameters.ki,
						kd: initialParameters.kd,
						kdFilterN: initialParameters.kd_filter_N,
						windupLimitPercentage: initialParameters.windup_limit_percentage,
					},
				});

				genericMock = createDeviceMock({
					macAddress: MAC_B,
					modelName: "generic",
					customName: "Generic heater",
				});

				panelServer = panelMock.server;
				genericServer = genericMock.server;

				const [panelPort, genericPort] = await Promise.all([
					startTestServer(panelServer),
					startTestServer(genericServer),
				]);

				await configureHarness(
					harness,
					[deviceConfig("PID panel", panelPort), deviceConfig("Generic heater", genericPort)],
					{
						apiTimeout: 3,
						pollInterval1: 30,
						pollInterval2: 120,
					},
				);

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					{ level: "info", message: `(${deviceId(MAC_B)}) initialized at ` },
				]);

				for (const [key, value] of [
					["kp", initialParameters.kp],
					["ki", initialParameters.ki],
					["kd", initialParameters.kd],
					["kd_filter_N", initialParameters.kd_filter_N],
					["windup_limit_percentage", initialParameters.windup_limit_percentage],
				] as Array<[string, number]>) {
					await waitForState(
						harness,
						deviceState(MAC_A, `settings.pid_parameters.${key}`),
						state => state.val === value && state.ack === true,
					);
				}

				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
				await waitForState(harness, deviceState(MAC_B, "info.connection"), state => state.val === true);
			});

			after(async () => {
				await Promise.all([closeTestServer(panelServer), closeTestServer(genericServer)]);
			});

			it("creates PID settings only for Panel heaters and reads all parameters", async () => {
				const harness = getTestHarness(getHarness);

				assert.ok(
					await harness.objects.getObjectAsync(`${deviceRoot(MAC_A)}.settings.pid_parameters`),
					"Panel heater must have the PID parameter channel.",
				);

				assert.strictEqual(
					await harness.objects.getObjectAsync(`${deviceRoot(MAC_B)}.settings.pid_parameters`),
					null,
					"Generic device must not have the PID parameter channel.",
				);

				for (const [key, expectedValue] of [
					["kp", initialParameters.kp],
					["ki", initialParameters.ki],
					["kd", initialParameters.kd],
					["kd_filter_N", initialParameters.kd_filter_N],
					["windup_limit_percentage", initialParameters.windup_limit_percentage],
				] as Array<[string, number]>) {
					const stateId = deviceState(MAC_A, `settings.pid_parameters.${key}`);
					const state = await harness.states.getStateAsync(stateId);

					assert.strictEqual(state?.val, expectedValue, `Unexpected value for ${key}.`);
					assert.strictEqual(state?.ack, true, `Initial value for ${key} must be acknowledged.`);
					assert.ok(await harness.objects.getObjectAsync(stateId), `PID state ${key} must exist.`);
				}

				assert.strictEqual(
					panelMock.countRequests("GET", "/pid-parameters"),
					1,
					"Panel heater must read PID parameters once during initialization.",
				);

				assert.strictEqual(
					genericMock.countRequests("GET", "/pid-parameters"),
					0,
					"Generic device must not request PID parameters.",
				);

				for (const key of ["kp", "ki", "kd", "kd_filter_N", "windup_limit_percentage"]) {
					assert.strictEqual(
						await harness.objects.getObjectAsync(deviceState(MAC_B, `settings.pid_parameters.${key}`)),
						null,
						`Generic device must not create PID state ${key}.`,
					);
				}
			});

			it("writes the complete PID parameter set and rejects invalid windup limits", async function (this: Mocha.Context) {
				this.timeout(30000);
				const harness = getTestHarness(getHarness);

				const updates: Array<{
					key: keyof typeof initialParameters;
					value: number;
				}> = [
					{ key: "kp", value: 72 },
					{ key: "ki", value: 0.03 },
					{ key: "kd", value: 4600 },
					{ key: "kd_filter_N", value: 65 },
					{ key: "windup_limit_percentage", value: 90 },
				];

				let expectedParameters = { ...initialParameters };

				for (const update of updates) {
					const requestOffset = panelMock.requests.length;
					const writePromise = panelMock.waitForRequest("POST", "/pid-parameters", requestOffset);

					await harness.states.setStateAsync(deviceState(MAC_A, `settings.pid_parameters.${update.key}`), {
						val: update.value,
						ack: false,
					});

					const write = await writePromise;
					// The readback must arrive after this write, not from an earlier polling request.
					const readBackPromise = panelMock.waitForRequest(
						"GET",
						"/pid-parameters",
						panelMock.requests.indexOf(write) + 1,
					);

					expectedParameters = {
						...expectedParameters,
						[update.key]: update.value,
					};

					assert.deepStrictEqual(
						write.body,
						expectedParameters,
						`Unexpected PID parameter payload after changing ${update.key}.`,
					);

					await readBackPromise;

					await waitForState(
						harness,
						deviceState(MAC_A, `settings.pid_parameters.${update.key}`),
						state => state.val === update.value && state.ack === true,
					);
					currentPidParameters = { ...expectedParameters };
				}

				// A failed POST must release the mutex before re-reading the complete PID parameter set.
				const kpStateId = deviceState(MAC_A, "settings.pid_parameters.kp");
				const previousKp = expectedParameters.kp;
				const requestOffset = panelMock.requests.length;
				failPostPaths.push("/pid-parameters");
				const failedWritePromise = panelMock.waitForRequest("POST", "/pid-parameters", requestOffset);
				try {
					await harness.states.setStateAsync(kpStateId, { val: 75, ack: false });
					const failedWrite = await failedWritePromise;
					assert.strictEqual((failedWrite.body as Record<string, unknown>).kp, 75);
					await panelMock.waitForRequest(
						"GET",
						"/pid-parameters",
						panelMock.requests.indexOf(failedWrite) + 1,
					);
					await waitForState(harness, kpStateId, state => state.ack === true && state.val === previousKp);
				} finally {
					failPostPaths.splice(failPostPaths.indexOf("/pid-parameters"), 1);
				}

				const postsBeforeInvalidValue = panelMock.countRequests("POST", "/pid-parameters");
				const invalidWindupStateId = deviceState(MAC_A, "settings.pid_parameters.windup_limit_percentage");
				failureDiagnostics.pidValidationStep = "windup_limit_percentage=101";
				try {
					await panelMock.assertNoRequestAfter(
						async () => {
							const requestOffset = panelMock.requests.length;
							await harness.states.setStateAsync(invalidWindupStateId, {
								val: 101,
								ack: false,
							});
							await panelMock.waitForRequest("GET", "/pid-parameters", requestOffset);
							await waitForState(
								harness,
								invalidWindupStateId,
								state => state.ack === true && state.val === expectedParameters.windup_limit_percentage,
							);
						},
						"POST",
						"/pid-parameters",
					);
				} catch (error) {
					throw new Error("PID validation failed while rejecting windup_limit_percentage=101.", {
						cause: error,
					});
				}
				failureDiagnostics.pidValidationStep = undefined;

				assert.strictEqual(
					panelMock.countRequests("POST", "/pid-parameters"),
					postsBeforeInvalidValue,
					"An invalid windup limit must not be sent to the API.",
				);

				assert.ok(
					harness.hasLog(/expected a value between 0 and 100/, "warn"),
					"An invalid windup limit must be reported.",
				);

				assert.strictEqual(
					genericMock.countRequests("POST", "/pid-parameters"),
					0,
					"Generic device must never receive PID parameter writes.",
				);
			});

			it("rejects negative and non-finite PID parameters", async function (this: Mocha.Context) {
				this.timeout(30000);

				const harness = getTestHarness(getHarness);

				const parameterKeys = ["kp", "ki", "kd", "kd_filter_N", "windup_limit_percentage"] as const;

				const invalidValues = [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

				const postsBeforeInvalid = panelMock.countRequests("POST", "/pid-parameters");
				failureDiagnostics.pidValidationStep = undefined;

				for (const key of parameterKeys) {
					const stateId = deviceState(MAC_A, `settings.pid_parameters.${key}`);

					for (const value of invalidValues) {
						const valueLabel = Number.isNaN(value)
							? "NaN"
							: value === Number.POSITIVE_INFINITY
								? "Infinity"
								: value === Number.NEGATIVE_INFINITY
									? "-Infinity"
									: String(value);
						const step = `${key}=${valueLabel}`;
						failureDiagnostics.pidValidationStep = step;

						try {
							await panelMock.assertNoRequestAfter(
								async () => {
									const requestOffset = panelMock.requests.length;
									await harness.states.setStateAsync(stateId, {
										val: value,
										ack: false,
									});
									await panelMock.waitForRequest("GET", "/pid-parameters", requestOffset);
									await waitForState(
										harness,
										stateId,
										state => state.ack === true && state.val === currentPidParameters[key],
									);
								},
								"POST",
								"/pid-parameters",
							);
						} catch (error) {
							throw new Error(`PID validation failed while rejecting ${step}.`, {
								cause: error,
							});
						}
						failureDiagnostics.pidValidationStep = undefined;
					}
				}

				// Windup limit must additionally reject values above 100.
				const invalidWindupStateId = deviceState(MAC_A, "settings.pid_parameters.windup_limit_percentage");
				failureDiagnostics.pidValidationStep = "windup_limit_percentage=101";
				try {
					await panelMock.assertNoRequestAfter(
						async () => {
							const requestOffset = panelMock.requests.length;
							await harness.states.setStateAsync(invalidWindupStateId, {
								val: 101,
								ack: false,
							});
							await panelMock.waitForRequest("GET", "/pid-parameters", requestOffset);
							await waitForState(
								harness,
								invalidWindupStateId,
								state =>
									state.ack === true && state.val === currentPidParameters.windup_limit_percentage,
							);
						},
						"POST",
						"/pid-parameters",
					);
				} catch (error) {
					throw new Error("PID validation failed while rejecting windup_limit_percentage=101.", {
						cause: error,
					});
				}
				failureDiagnostics.pidValidationStep = undefined;

				assert.strictEqual(
					panelMock.countRequests("POST", "/pid-parameters"),
					postsBeforeInvalid,
					"No invalid PID parameter must be sent to the Mill API.",
				);

				assert.ok(
					harness.hasLog(/expected a finite non-negative number/, "warn"),
					"Negative PID parameters must generate a warning.",
				);

				assert.ok(
					harness.hasLog(/expected a value between 0 and 100/, "warn"),
					"An invalid windup limit must generate a warning.",
				);

				assert.strictEqual(
					genericMock.countRequests("POST", "/pid-parameters"),
					0,
					"Generic devices must never receive PID parameter writes.",
				);
			});
			it("restores controller type and limited heating power after failed writes", async function (this: Mocha.Context) {
				this.timeout(20000);
				const harness = getTestHarness(getHarness);
				const cases = [
					{
						endpoint: "/controller-type",
						state: "settings.controller_type",
						value: "hysteresis_or_slow_pid",
						expected: "pid",
					},
					{
						endpoint: "/limited-heating-power",
						state: "settings.limited_heating_power",
						value: 80,
						expected: 100,
					},
				];

				for (const testCase of cases) {
					const stateId = deviceState(MAC_A, testCase.state);
					const requestOffset = panelMock.requests.length;
					failPostPaths.push(testCase.endpoint);
					const writePromise = panelMock.waitForRequest("POST", testCase.endpoint, requestOffset);
					try {
						await harness.states.setStateAsync(stateId, { val: testCase.value, ack: false });
						const writeRequest = await writePromise;
						await panelMock.waitForRequest(
							"GET",
							testCase.endpoint,
							panelMock.requests.indexOf(writeRequest) + 1,
						);
						await waitForState(
							harness,
							stateId,
							state => state.ack === true && state.val === testCase.expected,
						);
					} finally {
						failPostPaths.splice(failPostPaths.indexOf(testCase.endpoint), 1);
					}
				}
			});
		});
		suite("30 - Cloud communication", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;
			const stateId = deviceState(MAC_A, "system.cloud_communication");
			const cloudCommunication = { value: false };

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("30 - Cloud communication");

				const harness = getTestHarness(getHarness);
				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					cloudCommunication,
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Cloud communication test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForState(harness, stateId, state => state.val === false && state.ack === true);
				await waitForState(
					harness,
					deviceState(MAC_A, "system.cloud_communication"),
					state => state.val === false && state.ack === true,
				);

				await waitForState(
					harness,
					deviceState(MAC_A, "settings.weekly_program.timers"),
					state => state.ack === true,
				);
			});

			after(async () => {
				await closeTestServer(server);
			});

			it("creates the cloud communication state and reads its initial value", async () => {
				const harness = getTestHarness(getHarness);
				const object = await harness.objects.getObjectAsync(stateId);

				assert.ok(object, "Cloud communication state must exist.");
				assert.strictEqual(object.common.type, "boolean");
				assert.strictEqual(object.common.role, "switch.setting");
				assert.strictEqual(object.common.read, true);
				assert.strictEqual(object.common.write, true);

				const state = await harness.states.getStateAsync(stateId);
				assert.strictEqual(state?.val, false);
				assert.strictEqual(state?.ack, true);

				assert.ok(
					mock.countRequests("GET", "/cloud-communication") >= 1,
					"Cloud communication must be read during initialization.",
				);
			});

			it("writes cloud communication settings and acknowledges successful changes", async function (this: Mocha.Context) {
				this.timeout(15000);
				const harness = getTestHarness(getHarness);

				for (const value of [true, false]) {
					const requestOffset = mock.requests.length;
					const writePromise = mock.waitForRequest("POST", "/cloud-communication", requestOffset);

					await harness.states.setStateAsync(stateId, {
						val: value,
						ack: false,
					});

					const write = await writePromise;

					assert.deepStrictEqual(write.body, { value });

					await waitForState(harness, stateId, state => state.val === value && state.ack === true);
				}

				assert.strictEqual(
					mock.countRequests("POST", "/cloud-communication"),
					2,
					"Both cloud communication changes must be sent to the API.",
				);

				assert.strictEqual(
					mock.countRequests("POST", "/reboot"),
					0,
					"The adapter must not reboot the heater automatically.",
				);
			});
			it("refreshes cloud communication during slow polling", async function (this: Mocha.Context) {
				this.timeout(40000);

				const harness = getTestHarness(getHarness);
				const initialGetCount = mock.countRequests("GET", "/cloud-communication");

				assert.ok(initialGetCount > 0);

				// Simulate an external change directly on the heater.
				const pollingRequest = waitForPollingRequests(mock, "/cloud-communication", 7);

				cloudCommunication.value = true;

				await pollingRequest;

				assert.ok(
					mock.countRequests("GET", "/cloud-communication") > initialGetCount,
					"Cloud communication must be read again during slow polling.",
				);

				await waitForState(harness, stateId, state => state.ack === true && state.val === true);
			});
		});

		suite("31 - Vacation mode", getHarness => {
			let server: http.Server | undefined;
			let mock: TrackedServer;

			const endpoint = "/vacation-mode";
			const periodStateId = deviceState(MAC_A, "settings.vacation_mode.period");
			const resetStateId = deviceState(MAC_A, "settings.vacation_mode.reset");

			const initialStart = new Date(2027, 0, 15, 12, 30);
			const vacationMode = {
				startTimestamp: toUnixTimestampMinutes(initialStart),
				endTimestamp: 0,
			};

			const initialPeriod = {
				start: formatLocalDateTime(initialStart),
				end: null,
			};

			const initialPeriodJson = JSON.stringify(initialPeriod, null, 2);
			const clearedPeriodJson = JSON.stringify({ start: null, end: null }, null, 2);

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("31 - Vacation mode");

				const harness = getTestHarness(getHarness);

				mock = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					vacationMode,
				});

				server = mock.server;
				const port = await startTestServer(server);

				await configureHarness(harness, [deviceConfig("Vacation mode test", port)], {
					apiTimeout: 3,
					pollInterval1: 4,
					pollInterval2: 7,
				});

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` }]);

				await waitForState(
					harness,
					periodStateId,
					state => state.ack === true && state.val === initialPeriodJson,
				);
			});

			after(async () => closeTestServer(server));

			it("creates vacation mode states and reads the initial period", async () => {
				const harness = getTestHarness(getHarness);

				const periodObject = await harness.objects.getObjectAsync(periodStateId);
				const resetObject = await harness.objects.getObjectAsync(resetStateId);

				assert.ok(periodObject);
				assert.strictEqual(periodObject.common.type, "string");
				assert.strictEqual(periodObject.common.read, true);
				assert.strictEqual(periodObject.common.write, true);

				assert.ok(resetObject);
				assert.strictEqual(resetObject.common.type, "boolean");
				assert.strictEqual(resetObject.common.write, true);

				assert.ok(
					mock.countRequests("GET", endpoint) >= 1,
					"Vacation mode must be read during initialization.",
				);

				const state = await harness.states.getStateAsync(periodStateId);

				assert.strictEqual(state?.val, initialPeriodJson);
				assert.strictEqual(state?.ack, true);

				// Verify that zero timestamps are represented as null.
				assert.deepStrictEqual(JSON.parse(String(state?.val)), {
					start: formatLocalDateTime(initialStart),
					end: null,
				});
			});

			it("refreshes vacation mode during slow polling", async function (this: Mocha.Context) {
				this.timeout(40000);

				const harness = getTestHarness(getHarness);

				const externalStart = new Date(2027, 1, 1, 9, 15);
				const externalEnd = new Date(2027, 1, 5, 18, 30);

				const expectedPeriod = {
					start: formatLocalDateTime(externalStart),
					end: formatLocalDateTime(externalEnd),
				};

				const readsBefore = mock.countRequests("GET", endpoint);
				const pollingRequest = waitForPollingRequests(mock, endpoint, 7);

				// Simulate a change made directly on the heater.
				vacationMode.startTimestamp = toUnixTimestampMinutes(externalStart);
				vacationMode.endTimestamp = toUnixTimestampMinutes(externalEnd);

				await pollingRequest;

				assert.ok(mock.countRequests("GET", endpoint) > readsBefore);

				await waitForState(
					harness,
					periodStateId,
					state => state.ack === true && state.val === JSON.stringify(expectedPeriod, null, 2),
				);
			});

			it("writes vacation periods and converts local dates to API timestamps", async function (this: Mocha.Context) {
				this.timeout(15000);

				const harness = getTestHarness(getHarness);

				const start = new Date(2027, 1, 10, 8, 30);
				const end = new Date(2027, 1, 15, 22, 0);

				const period = {
					start: formatLocalDateTime(start),
					end: formatLocalDateTime(end),
				};

				const writePromise = mock.waitForRequest("POST", endpoint, mock.requests.length);

				await harness.states.setStateAsync(periodStateId, {
					val: JSON.stringify(period),
					ack: false,
				});

				const request = await writePromise;

				assert.deepStrictEqual(request.body, {
					start_timestamp: toUnixTimestampMinutes(start),
					end_timestamp: toUnixTimestampMinutes(end),
				});

				await waitForState(
					harness,
					periodStateId,
					state => state.ack === true && state.val === JSON.stringify(period, null, 2),
				);

				// A single date may be set while the other one is disabled.
				const partialPeriod = {
					start: formatLocalDateTime(start),
					end: null,
				};

				const partialWrite = mock.waitForRequest("POST", endpoint, mock.requests.length);

				await harness.states.setStateAsync(periodStateId, {
					val: JSON.stringify(partialPeriod),
					ack: false,
				});

				assert.deepStrictEqual((await partialWrite).body, {
					start_timestamp: toUnixTimestampMinutes(start),
					end_timestamp: 0,
				});

				await waitForState(
					harness,
					periodStateId,
					state => state.ack === true && state.val === JSON.stringify(partialPeriod, null, 2),
				);
			});

			it("resets both vacation timestamps", async () => {
				const harness = getTestHarness(getHarness);

				const resetRequest = mock.waitForRequest("POST", endpoint, mock.requests.length);

				await harness.states.setStateAsync(resetStateId, {
					val: true,
					ack: false,
				});

				assert.deepStrictEqual((await resetRequest).body, {
					start_timestamp: 0,
					end_timestamp: 0,
				});

				await waitForState(
					harness,
					periodStateId,
					state => state.ack === true && state.val === clearedPeriodJson,
				);

				await waitForState(harness, resetStateId, state => state.ack === true && state.val === false);

				assert.strictEqual(vacationMode.startTimestamp, 0, "Start timestamp must be reset.");

				assert.strictEqual(vacationMode.endTimestamp, 0, "End timestamp must be reset.");
			});

			it("rejects invalid vacation periods and restores the current API values", async function (this: Mocha.Context) {
				this.timeout(25000);

				const harness = getTestHarness(getHarness);

				const invalidPeriods = [
					"{",
					"null",
					"[]",
					JSON.stringify({
						start: "15.01.2027 12:30",
						end: null,
						extra: true,
					}),
					JSON.stringify({
						start: 123,
						end: null,
					}),
					JSON.stringify({
						start: "31.02.2027 12:30",
						end: null,
					}),
					JSON.stringify({
						start: "2027-01-15T12:30",
						end: null,
					}),
					JSON.stringify({
						start: "20.01.2027 12:30",
						end: "19.01.2027 12:30",
					}),
					JSON.stringify({
						start: "20.01.2027 12:30",
						end: "20.01.2027 12:30",
					}),
				];

				const postsBefore = mock.countRequests("POST", endpoint);

				for (const invalidPeriod of invalidPeriods) {
					const restoreRequest = mock.waitForRequest("GET", endpoint, mock.requests.length);

					await mock.assertNoRequestAfter(
						async () => {
							await harness.states.setStateAsync(periodStateId, {
								val: invalidPeriod,
								ack: false,
							});

							// Invalid values trigger a GET to restore the current API values.
							await restoreRequest;
						},
						"POST",
						endpoint,
					);

					await waitForState(
						harness,
						periodStateId,
						state => state.ack === true && state.val === clearedPeriodJson,
					);
				}

				assert.strictEqual(
					mock.countRequests("POST", endpoint),
					postsBefore,
					"Invalid vacation periods must never be sent to the Mill API.",
				);
			});
		});
		suite("32 - Persistent MAC ownership", getHarness => {
			let serverA: http.Server | undefined;
			let serverB: http.Server | undefined;
			let mockA: TrackedServer;
			let mockB: TrackedServer;
			let ownerHost: string;

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("32 - Persistent MAC ownership");

				const harness = getTestHarness(getHarness);

				// The genuine device responds slowly.
				mockA = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					customName: "Genuine heater",
					statusDelayMs: 500,
				});

				// The spoofed device responds immediately with the same MAC.
				mockB = createDeviceMock({
					macAddress: MAC_A,
					modelName: "generic",
					customName: "Spoofed heater",
				});

				serverA = mockA.server;
				serverB = mockB.server;

				const [portA, portB] = await Promise.all([startTestServer(serverA), startTestServer(serverB)]);

				ownerHost = `127.0.0.1:${portA}`;

				// Seed a previously known MAC tree assigned to the genuine device.
				await seedDeviceTree(harness, MAC_A, {
					host: "",
					ownerHost,
					retiredAt: 1,
					connected: false,
					operationKey: "genuine-device-history",
				});

				// Start the spoofed endpoint first.
				await configureHarness(
					harness,
					[deviceConfig("Spoofed device", portB), deviceConfig("Genuine device", portA)],
					{
						apiTimeout: 3,
						pollInterval1: 4,
						pollInterval2: 7,
					},
				);

				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					{ level: "error", message: "already assigned to another configured device" },
				]);

				await mockB.waitForRequest("GET", "/status", 0);
				await mockA.waitForRequest("GET", "/status", 0);

				// Wait until the genuine device has successfully initialized.
				await waitForState(
					harness,
					deviceState(MAC_A, "status.custom_name"),
					state => state.val === "Genuine heater",
				);

				await waitForState(harness, deviceState(MAC_A, "info.connection"), state => state.val === true);
			});

			after(async () => {
				await Promise.all([closeTestServer(serverA), closeTestServer(serverB)]);
			});

			it("preserves the original owner when another configured host reports its MAC first", async () => {
				const harness = getTestHarness(getHarness);

				const root = await harness.objects.getObjectAsync(deviceRoot(MAC_A));

				assert.ok(root, "The existing MAC tree must remain.");

				assert.strictEqual(
					root.native.ownerHost,
					ownerHost,
					"The original owner must remain assigned to the genuine host.",
				);

				assert.strictEqual(root.native.host, ownerHost, "The active MAC tree must point to the genuine host.");

				assert.strictEqual(
					root.common.name,
					"Genuine device",
					"The spoofed device must not overwrite the original device name.",
				);

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "status.custom_name"))).val,
					"Genuine heater",
					"The spoofed status response must not overwrite the genuine device data.",
				);

				assert.ok(
					mockB.countRequests("GET", "/status") > 0,
					"The spoofed device must have attempted identification.",
				);

				assert.ok(
					mockA.countRequests("GET", "/control-status") > 0,
					"The genuine device must continue polling.",
				);

				assert.strictEqual(
					mockB.countRequests("GET", "/control-status"),
					0,
					"The spoofed device must not continue polling.",
				);

				assert.ok(
					harness.hasLog(/already assigned to configured host/, "error"),
					"The rejected ownership claim must be logged.",
				);

				// Commands must continue to be routed to the genuine device.
				const writePromise = mockA.waitForRequest("POST", "/set-temperature", mockA.requests.length);

				await harness.states.setStateAsync(deviceState(MAC_A, "control-status.set_temperature"), {
					val: 23,
					ack: false,
				});

				assert.deepStrictEqual(
					(await writePromise).body,
					{ type: "Normal", value: 23 },
					"The command must reach the genuine device.",
				);

				assert.strictEqual(
					mockB.countRequests("POST", "/set-temperature"),
					0,
					"The spoofed device must never receive commands.",
				);
			});
		});

		suite("33 - Power and energy", getHarness => {
			const powerId = "0_userdata.0.meter.power";
			const energyId = "0_userdata.0.meter.energy";
			const servers: http.Server[] = [];
			let mockB: TrackedServer;

			/**
			 * Creates one external numeric data point.
			 *
			 * @param id Full state ID.
			 * @param unit Unit of the value.
			 * @param val Initial value.
			 */
			async function createExternalState(id: string, unit: string, val: number): Promise<void> {
				const harness = getTestHarness(getHarness);
				await harness.objects.setObjectAsync(id, {
					type: "state",
					common: { name: id, type: "number", role: "value", unit, read: true, write: false },
					native: {},
				});
				await harness.states.setStateAsync(id, { val, ack: true, q: 0 });
			}

			/**
			 * Creates a writable consumption setting before the adapter starts.
			 *
			 * @param macAddress Device MAC.
			 * @param id State ID below consumption.
			 * @param val Initial setting.
			 */
			async function seedConsumptionSetting(macAddress: string, id: string, val: string): Promise<void> {
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(macAddress, `consumption.${id}`);
				await harness.objects.setObjectAsync(stateId, {
					type: "state",
					common: { name: id, type: "string", role: "text", read: true, write: true },
					native: {},
				});
				await harness.states.setStateAsync(stateId, { val, ack: true, q: 0 });
			}

			/**
			 * Seeds a numeric consumption state retained from a previous adapter run.
			 *
			 * @param macAddress Device MAC.
			 * @param id State ID below consumption.
			 * @param val Stored numeric value.
			 */
			async function seedConsumption(macAddress: string, id: string, val: number): Promise<void> {
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(macAddress, `consumption.${id}`);
				const isEnergy = id === "energy";
				await harness.objects.setObjectAsync(stateId, {
					type: "state",
					common: {
						name: id,
						type: "number",
						// Existing state fixtures are not a test of adapter metadata.
						role: isEnergy ? "value" : "value.power",
						unit: isEnergy ? "kWh" : "W",
						read: true,
						write: false,
					},
					native: {},
				});
				await harness.states.setStateAsync(stateId, { val, ack: true, q: 0 });
			}

			/**
			 * Seeds a stored total and its matching external-counter baseline.
			 *
			 * @param macAddress Device MAC.
			 * @param value Stored cumulative energy in kWh.
			 * @param counterValue Last external reading in kWh.
			 * @param counterId External state ID.
			 */
			async function seedEnergy(
				macAddress: string,
				value: number,
				counterValue: number,
				counterId: string,
			): Promise<void> {
				const harness = getTestHarness(getHarness);
				const stateId = deviceState(macAddress, "consumption.energy");
				await harness.objects.setObjectAsync(stateId, {
					type: "state",
					common: {
						name: "Total consumed energy",
						type: "number",
						// Metadata is tested independently from this persisted-state fixture.
						role: "value",
						unit: "kWh",
						read: true,
						write: false,
					},
					native: {},
				});
				await harness.states.setStateAsync(stateId, { val: value, ack: true, q: 0 });

				const baselineId = deviceState(macAddress, "consumption.energy_baseline");
				await harness.objects.setObjectAsync(baselineId, {
					type: "state",
					common: {
						name: "External energy counter baseline",
						type: "string",
						role: "json",
						read: true,
						write: false,
					},
					native: {},
				});
				await harness.states.setStateAsync(baselineId, {
					val: JSON.stringify({ counterId, value: counterValue, ts: Date.now() - 3_600_000 }),
					ack: true,
					q: 0,
				});
			}

			/**
			 * Reads a consumption state from one device tree.
			 *
			 * @param macAddress Device MAC.
			 * @param id State ID below consumption.
			 * @returns Current state value, if available.
			 */
			async function value(macAddress: string, id: string): Promise<ioBroker.StateValue | undefined> {
				const harness = getTestHarness(getHarness);
				return (await harness.states.getStateAsync(deviceState(macAddress, `consumption.${id}`)))?.val;
			}

			before(async function (this: Mocha.Context) {
				this.timeout(35000);
				logSuiteStart("33 - Power and energy");
				const harness = getTestHarness(getHarness);
				const mockA = createDeviceMock({ macAddress: MAC_A, controlStatusOverrides: { current_power: 9000 } });
				mockB = createDeviceMock({ macAddress: MAC_B, controlStatusOverrides: { current_power: 750 } });
				servers.push(mockA.server, mockB.server);
				const portA = await startTestServer(mockA.server);
				const portB = await startTestServer(mockB.server);

				await createExternalState(powerId, "W", 600);
				await createExternalState(energyId, "Wh", 5000);

				await seedDeviceTree(harness, MAC_A, { host: `127.0.0.1:${portA}` });
				await seedConsumption(MAC_A, "energy", 12.5);

				await seedDeviceTree(harness, MAC_B, { host: `127.0.0.1:${portB}` });
				await seedEnergy(MAC_B, 3, 4.5, energyId);
				await seedConsumptionSetting(MAC_B, "power_source", "external");
				await seedConsumptionSetting(MAC_B, "power_source_id", powerId);
				await seedConsumptionSetting(MAC_B, "energy_source", "external");
				await seedConsumptionSetting(MAC_B, "energy_source_id", energyId);

				// A device tree that is no longer configured keeps its last numeric values but marks power as unavailable.
				await seedDeviceTree(harness, MAC_OLD);
				await seedConsumption(MAC_OLD, "power", 700);
				await seedConsumption(MAC_OLD, "energy", 8);

				await configureHarness(
					harness,
					[deviceConfig("Mill power", portA), deviceConfig("External measurement", portB)],
					{ apiTimeout: 1, pollInterval1: 2, pollInterval2: 60 },
				);
				await harness.startAdapterAndWait();
				await waitForAdapterLogs(harness, [
					{ level: "info", message: `(${deviceId(MAC_A)}) initialized at ` },
					{ level: "info", message: `(${deviceId(MAC_B)}) initialized at ` },
				]);
			});

			after(async () => {
				await Promise.all(servers.map(server => closeTestServer(server)));
			});

			it("publishes Mill power and integrates it into the retained total", async function (this: Mocha.Context) {
				this.timeout(20000);
				const harness = getTestHarness(getHarness);
				await waitForState(harness, deviceState(MAC_A, "consumption.power"), state => state.val === 9000);
				await waitForState(
					harness,
					deviceState(MAC_A, "consumption.energy"),
					state => typeof state.val === "number" && state.val > 12.504,
					15000,
				);
				assert.strictEqual(await value(MAC_A, "power_source"), "mill");
				assert.strictEqual(await value(MAC_A, "power_status"), "ok");
				assert.strictEqual(await value(MAC_A, "energy_source"), "power");

				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_A, "consumption.power_max_age")))?.val,
					0,
				);
			});

			it("restores the total and applies the external counter delta after startup", async function (this: Mocha.Context) {
				this.timeout(15000);
				const harness = getTestHarness(getHarness);
				await waitForState(harness, deviceState(MAC_B, "consumption.energy"), state => state.val === 3.5);
				const baseline = JSON.parse(String(await value(MAC_B, "energy_baseline"))) as Record<string, unknown>;
				assert.strictEqual(baseline.counterId, energyId);
				assert.strictEqual(baseline.value, 5);
				assert.strictEqual(await value(MAC_B, "power_source"), "external");
				assert.strictEqual(await value(MAC_B, "energy_source"), "external");
			});

			it("uses the external source states without changing the original Mill data point", async function (this: Mocha.Context) {
				this.timeout(15000);
				const harness = getTestHarness(getHarness);
				await waitForState(harness, deviceState(MAC_B, "consumption.power"), state => state.val === 600);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_B, "control-status.current_power")))?.val,
					750,
				);
				await harness.states.setStateAsync(powerId, { val: 650.5, ack: true, q: 0 });
				await waitForState(harness, deviceState(MAC_B, "consumption.power"), state => state.val === 650.5);
				await harness.states.setStateAsync(energyId, { val: 5001, ack: true, q: 0 });
				await waitForState(harness, deviceState(MAC_B, "consumption.energy"), state => state.val === 3.501);
			});

			it("keeps the previous power value and marks its quality bad when the source fails", async function (this: Mocha.Context) {
				this.timeout(15000);
				const harness = getTestHarness(getHarness);
				await harness.states.setStateAsync(powerId, { val: 650.5, ack: true, q: 0x42 });
				await waitForState(
					harness,
					deviceState(MAC_B, "consumption.power_status"),
					state => state.val === "unavailable",
				);
				await mockB.waitForRequest("GET", "/control-status", mockB.requests.length);
				const power = await harness.states.getStateAsync(deviceState(MAC_B, "consumption.power"));
				assert.strictEqual(power?.val, 650.5);
				assert.strictEqual(power?.q, 0x41);
				assert.ok(harness.hasLog("cannot be used: the value is marked with quality 0x42", "warn"));

				await harness.states.setStateAsync(powerId, { val: 0, ack: true, q: 0 });
				await waitForState(
					harness,
					deviceState(MAC_B, "consumption.power_status"),
					state => state.val === "ok",
				);
				assert.strictEqual(await value(MAC_B, "power"), 0);
			});

			it("retains numeric values on shutdown and never writes to the external data points", async function (this: Mocha.Context) {
				this.timeout(20000);
				const harness = getTestHarness(getHarness);
				const stop = harness.stopAdapter();
				assert.ok(stop, "The test adapter should still be running.");
				await stop;

				for (const [macAddress, expectedPower] of [
					[MAC_A, 9000],
					[MAC_B, 0],
				] as const) {
					const power = await harness.states.getStateAsync(deviceState(macAddress, "consumption.power"));
					assert.strictEqual(power?.val, expectedPower);
					assert.strictEqual(power?.q, 0x41);
					assert.strictEqual(await value(macAddress, "power_status"), "inactive");
				}
				assert.strictEqual(await value(MAC_B, "energy"), 3.501);
				const energy = await harness.states.getStateAsync(deviceState(MAC_B, "consumption.energy"));
				assert.strictEqual(energy?.q, 0x41);

				assert.strictEqual(await value(MAC_OLD, "power"), 700);
				assert.strictEqual(
					(await harness.states.getStateAsync(deviceState(MAC_OLD, "consumption.power")))?.q,
					0x41,
				);
				assert.strictEqual(await value(MAC_OLD, "energy"), 8);

				for (const [id, expected] of [
					[powerId, 0],
					[energyId, 5001],
				] as const) {
					const state = await harness.states.getStateAsync(id);
					assert.strictEqual(state?.val, expected);
					assert.ok(!String(state.from).includes("millheater"), `${id} was written by the adapter`);
				}
			});
		});
	},
});
