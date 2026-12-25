const { spawnSync } = require("node:child_process");

const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const spawnOptions = {
    encoding: "utf8",
    shell: process.platform === "win32",
};

function runNpm(args, step) {
    const result = spawnSync(npmCommand, args, spawnOptions);

    if (result.error) {
        console.error(`Could not run npm ${step}: ${result.error.message}`);
        process.exit(1);
    }

    if (result.status !== 0) {
        process.stderr.write(result.stderr || "");
        process.stdout.write(result.stdout || "");
        process.exit(result.status || 1);
    }

    return result;
}

// Build first so the generated runtime files are present for the package dry run.
runNpm(["run", "build"], "build");

// Check the actual package file list. Lifecycle output must not pollute npm pack's stdout.
const packJson = runNpm(["pack", "--dry-run", "--json"], "pack");
let packageInfo;
try {
    const packages = JSON.parse(packJson.stdout);
    packageInfo = packages[0];
} catch (error) {
    console.error("Could not parse npm pack output:", error);
    process.stderr.write(packJson.stderr || "");
    process.exit(1);
}

if (!packageInfo || !Array.isArray(packageInfo.files) || !packageInfo.filename) {
    console.error("npm pack did not return the expected package information.");
    process.exit(1);
}

const files = new Set(packageInfo.files.map(file => file.path.replaceAll("\\", "/")));
const requiredFiles = [
    "build/main.js",
    "widgets/millheater/js/millheater.js",
];
const missingFiles = requiredFiles.filter(file => !files.has(file));
const leakedSources = [...files].filter(file => file.startsWith("src-vis/"));

if (missingFiles.length || leakedSources.length) {
    if (missingFiles.length) {
        console.error("Required runtime files missing from npm package:", missingFiles.join(", "));
    }
    if (leakedSources.length) {
        console.error("Development-only VIS TypeScript files found in npm package:", leakedSources.join(", "));
    }
    process.exit(1);
}

// dev-server captures this stdout and treats it as the tarball path.
const plainPack = runNpm(["pack", "--dry-run"], "plain pack output check");
const packedFilename = plainPack.stdout.trim();
if (packedFilename !== packageInfo.filename) {
    console.error(
        "npm pack stdout must contain only the tarball filename.",
        `Expected: ${packageInfo.filename}`,
        `Received: ${packedFilename}`,
    );
    process.exit(1);
}

console.log("npm package contents and dev-server-compatible pack output verified.");
