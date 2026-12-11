"use strict";

const http = require("node:http");
const net = require("node:net");

const ROUTES_ENV = "MILLHEATER_TEST_SERVER_PORTS";
/** @type {Map<number, string>} */
const hostsByPort = new Map();
let nextHostId = 0;

/**
 * Registers a local test server under a valid host name without exposing its port
 * in the adapter configuration.
 *
 * @param {number} port Dynamically assigned local HTTP server port.
 * @returns {string} Stable test-only hostname.
 */
function registerTestServer(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Invalid test server port.");
    }

    let hostname = hostsByPort.get(port);
    if (!hostname) {
        hostname = `millheater-test-${++nextHostId}.test`;
        hostsByPort.set(port, hostname);
    }

    /** @type {Record<string, number>} */
    let routes = {};
    try {
        const parsed = JSON.parse(process.env[ROUTES_ENV] || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            routes = parsed;
        }
    } catch {
        // Start with an empty route table if the test environment is malformed.
    }

    routes[hostname] = port;
    process.env[ROUTES_ENV] = JSON.stringify(routes);
    return hostname;
}

class TestServerAgent extends http.Agent {
    /**
     * @param {import("node:http").ClientRequestArgs} options
     */
    createConnection(options) {
        /** @type {Record<string, number>} */
        let routes = {};
        try {
            routes = JSON.parse(process.env[ROUTES_ENV] || "{}");
        } catch {
            // Fall back to the normal connection if the route table is malformed.
        }

        const hostname = String(options.hostname || options.host || "").toLowerCase();
        const port = routes[hostname];
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
            return super.createConnection(options);
        }

        return net.connect({ host: "127.0.0.1", port });
    }
}

// This module is imported by the integration-test process and preloaded into
// the adapter child process through NODE_OPTIONS.
http.globalAgent = new TestServerAgent();

module.exports = { registerTestServer };
