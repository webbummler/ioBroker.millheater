const fs = require("node:fs");
const path = require("node:path");
const { tests } = require("@iobroker/testing");

const rootDir = path.join(__dirname, "..");
const widgetRuntime = path.join(rootDir, "widgets", "millheater", "js", "millheater.js");

if (!fs.existsSync(widgetRuntime)) {
    throw new Error("Generated VIS 1 widget runtime is missing. Run npm run build:widgets first.");
}

// Validate the package files
tests.packageFiles(rootDir);
