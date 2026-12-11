"use strict";

const http = require("node:http");
const net = require("node:net");

/**
 * Test-only HTTP agent that redirects configured mock hostnames to their
 * dynamically assigned local test-server ports.
 *
 * The adapter configuration remains an ordinary hostname without a port.
 */
class TestServerAgent extends http.Agent {
    createConnection(options) {
        let routes = {};
        try {
            routes = JSON.parse(process.env.MILLHEATER_TEST_SERVER_PORTS || "{}");
        } catch {
            // Ignore invalid test configuration and use the normal connection.
        }

        const hostname = options.hostname || options.host || "";
        const port = routes[hostname];
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            return super.createConnection(options);
        }

        return net.connect({ host: "127.0.0.1", port });
    }
}

http.globalAgent = new TestServerAgent();
