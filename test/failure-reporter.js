"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Mocha = require("mocha");

const reportPath = path.join(process.cwd(), "test-failures.log");

/**
 * @typedef {object} MockServerSnapshot
 * @property {string} serverId
 * @property {boolean} listening
 * @property {number} openSocketCount
 * @property {string[]} pendingRequests
 * @property {string[]} recentRequests
 * @property {string[]} recentEvents
 * @property {string} [snapshotError]
 */

/**
 * @typedef {object} FailureSnapshot
 * @property {string | undefined} pidValidationStep
 * @property {MockServerSnapshot[]} mockServers
 * @property {Array<{timestamp?: Date | string, level?: string, message?: string, raw?: string}>} logs
 */

/**
 * Redacts network identifiers from captured adapter messages and error stacks.
 *
 * @param {unknown} value Text to sanitize
 * @returns {string} Sanitized text
 */
function sanitize(value) {
	return String(value)
		.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[IP]")
		.replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, "[MAC]");
}

/**
 * Captures diagnostics immediately, before later suites can replace their context.
 *
 * @returns {FailureSnapshot} Snapshot of the failing test's diagnostics
 */
function captureDiagnostics() {
	const shared = /** @type {any} */ (globalThis).__millheaterFailureDiagnostics || {};
	/** @type {MockServerSnapshot[]} */
	const mockServers = [];
	for (const getSnapshot of shared.mockServers || []) {
		try {
			mockServers.push(getSnapshot());
		} catch (error) {
			mockServers.push({
				serverId: "unknown",
				listening: false,
				openSocketCount: 0,
				pendingRequests: [],
				recentRequests: [],
				recentEvents: [],
				snapshotError: String(error),
			});
		}
	}
	/** @type {FailureSnapshot["logs"]} */
	const logs =
		shared.harness && typeof shared.harness.getLogs === "function"
			? shared.harness.getLogs().slice(-160)
			: [];

	return {
		pidValidationStep: shared.pidValidationStep,
		mockServers,
		logs,
	};
}

/**
 * Appends one diagnostic snapshot to the report lines.
 *
 * @param {string[]} lines Report lines
 * @param {FailureSnapshot} diagnostics Captured test diagnostics
 */
function appendDiagnostics(lines, diagnostics) {
	if (diagnostics.pidValidationStep) {
		lines.push("PID validation progress:", sanitize(diagnostics.pidValidationStep), "");
	}

	if (diagnostics.mockServers.length > 0) {
		lines.push("HTTP mock server diagnostics:");
		for (const snapshot of diagnostics.mockServers) {
			if (snapshot.snapshotError) {
				lines.push("Could not read mock diagnostics: " + sanitize(snapshot.snapshotError), "");
				continue;
			}

			lines.push(
				snapshot.serverId +
					": listening=" +
					snapshot.listening +
					", openSockets=" +
					snapshot.openSocketCount,
			);
			if (snapshot.pendingRequests.length > 0) {
				lines.push("Pending requests:", ...snapshot.pendingRequests.map(sanitize));
			}
			if (snapshot.recentRequests.length > 0) {
				lines.push("Recent completed requests:", ...snapshot.recentRequests.map(sanitize));
			}
			if (snapshot.recentEvents.length > 0) {
				lines.push("Recent connection/request/response events:", ...snapshot.recentEvents.map(sanitize));
			}
			lines.push("");
		}
	}

	if (diagnostics.logs.length > 0) {
		lines.push("Last adapter log messages:");
		for (const log of diagnostics.logs) {
			const timestamp = log.timestamp instanceof Date ? log.timestamp.toISOString() : log.timestamp || "";
			lines.push(sanitize(timestamp + " " + log.level + " " + (log.message || log.raw || "")));
		}
		lines.push("");
	}
}

/**
 * Writes a detailed diagnostic file only when Mocha reports a failure.
 */
class FailureReporter extends Mocha.reporters.Spec {
	/**
	 * @param {import("mocha").Runner} runner Mocha runner
	 * @param {object} options Reporter options
	 */
	constructor(runner, options) {
		super(runner, options);

		fs.rmSync(reportPath, { force: true });
		/** @type {Array<{title: string, type: string, stack: string, diagnostics: FailureSnapshot}>} */
		const failures = [];

		runner.on("fail", (runnable, error) => {
			failures.push({
				title: typeof runnable.fullTitle === "function" ? runnable.fullTitle() : runnable.title,
				type: runnable.type || runnable.constructor.name,
				stack: error && error.stack ? error.stack : String(error),
				diagnostics: captureDiagnostics(),
			});
		});

		runner.once("end", () => {
			if (failures.length === 0) {
				return;
			}

			const lines = [
				"Millheater integration test failures",
				"Generated: " + new Date().toISOString(),
				"",
			];

			for (const [index, failure] of failures.entries()) {
				lines.push(
					"== Failure " + (index + 1) + " [" + failure.type + "] ==",
					sanitize(failure.title),
					sanitize(failure.stack),
					"",
				);
				appendDiagnostics(lines, failure.diagnostics);
			}

			fs.writeFileSync(reportPath, lines.join("\n") + "\n", "utf8");
			process.stdout.write(
				"\nFailure diagnostics written to " + path.relative(process.cwd(), reportPath) + "\n",
			);
		});
	}
}

module.exports = FailureReporter;
