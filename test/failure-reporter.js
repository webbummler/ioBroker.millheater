"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Mocha = require("mocha");

const reportPath = path.join(process.cwd(), "test-failures.log");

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
		const failures = [];

		runner.on("fail", (runnable, error) => {
			failures.push({
				title: typeof runnable.fullTitle === "function" ? runnable.fullTitle() : runnable.title,
				type: runnable.type || runnable.constructor.name,
				stack: error && error.stack ? error.stack : String(error),
			});
		});

		runner.once("end", () => {
			if (failures.length === 0) {
				return;
			}

			const diagnostics = globalThis.__millheaterFailureDiagnostics || {};
			const lines = [
				"Millheater integration test failures",
				"Generated: " + new Date().toISOString(),
				"",
				"== Mocha failures ==",
			];

			for (const [index, failure] of failures.entries()) {
				lines.push(
					(index + 1) + ". [" + failure.type + "] " + sanitize(failure.title),
					sanitize(failure.stack),
					"",
				);
			}

			if (diagnostics.pidValidationStep) {
				lines.push("== PID validation progress ==", sanitize(diagnostics.pidValidationStep), "");
			}

			const mockServers = Array.isArray(diagnostics.mockServers) ? diagnostics.mockServers : [];
			if (mockServers.length > 0) {
				lines.push("== HTTP mock server diagnostics ==");
				for (const getSnapshot of mockServers) {
					try {
						const snapshot = getSnapshot();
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
					} catch (snapshotError) {
						lines.push("Could not read mock diagnostics: " + sanitize(snapshotError), "");
					}
				}
			}

			const logs =
				diagnostics.harness && typeof diagnostics.harness.getLogs === "function"
					? diagnostics.harness.getLogs()
					: [];
			if (logs.length > 0) {
				lines.push("== Last adapter log messages ==");
				for (const log of logs.slice(-160)) {
					const timestamp =
						log.timestamp instanceof Date ? log.timestamp.toISOString() : log.timestamp || "";
					lines.push(sanitize(timestamp + " " + log.level + " " + (log.message || log.raw || "")));
				}
			}

			fs.writeFileSync(reportPath, lines.join("\n") + "\n", "utf8");
			process.stdout.write(
				"\nFailure diagnostics written to " + path.relative(process.cwd(), reportPath) + "\n",
			);
		});
	}
}

module.exports = FailureReporter;
