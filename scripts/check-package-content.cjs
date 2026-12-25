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
// The pack command skips lifecycle scripts because prepack would otherwise build again.
runNpm(["run", "build"], "build");

const pack = runNpm(["pack", "--dry-run", "--json", "--ignore-scripts"], "pack");

let packageInfo;
try {
    const packages = JSON.parse(pack.stdout);
    packageInfo = packages[0];
} catch (error) {
    console.error("Could not parse npm pack output:", error);
    process.stderr.write(pack.stderr || "");
    process.exit(1);
}

if (!packageInfo || !Array.isArray(packageInfo.files)) {
    console.error("npm pack did not return a package file list.");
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

console.log("npm package contents verified: runtime files included, VIS TypeScript sources excluded.");
