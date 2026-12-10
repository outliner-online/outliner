// No browser installation, executable override, or fallback is allowed here.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = process.cwd();
const client = path.join(root, "client/node_modules");

(async () => {
    if (process.versions.node.split(".")[0] !== "22") throw new Error("Node 22 required");
    if (process.env.NODE_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        || fs.existsSync(".playwright-chromium-path")) throw new Error("Browser override forbidden");
    const pinned = require(path.join(root, "client/package-lock.json")).packages["node_modules/@playwright/test"].version;
    for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
        if (require(path.join(client, name, "package.json")).version !== pinned) {
            throw new Error("Checkout Playwright version mismatch");
        }
    }
    const java = spawnSync("java", ["-version"], { encoding: "utf8", timeout: 10000 });
    const javaVersion = `${java.stdout || ""}${java.stderr || ""}`.match(/version "(21\.[^"\s]+)"/);
    if (java.status !== 0 || !javaVersion) throw new Error("Java 21 required");
    const { chromium } = require(path.join(client, "playwright"));
    const browsers = require(path.join(client, "playwright-core/browsers.json"));
    const expected = browsers.browsers.find(b => b.name === "chromium");
    if (process.env.PILOT_VARIANT === "candidate"
        && !fs.realpathSync(chromium.executablePath()).startsWith("/ms-playwright/")) {
        throw new Error("Candidate must use baked Playwright Chromium");
    }
    const browser = await chromium.launch({ headless: true });
    let browserVersion;
    try {
        browserVersion = browser.version();
        if (browserVersion !== expected.browserVersion) throw new Error("Baked Chromium mismatch");
        const page = await browser.newPage();
        const response = await page.goto("http://127.0.0.1:7090/", {
            waitUntil: "domcontentloaded", timeout: 15000,
        });
        if (!response || !response.ok()) throw new Error("Local app did not respond successfully");
    } finally {
        await browser.close();
    }
    const config = require(path.join(root, "firebase.emulator.json"));
    for (const name of ["auth", "firestore", "storage", "functions", "hosting"]) {
        const port = config.emulators[name].port;
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid emulator port");
    }
    const hosting = await fetch(`http://127.0.0.1:${config.emulators.hosting.port}/api/health`, {
        signal: AbortSignal.timeout(10000), redirect: "error",
    });
    if (!hosting.ok) throw new Error("Local Hosting Functions rewrite failed");
    const health = await hosting.json();
    if (health.status !== "OK") throw new Error("Invalid emulator health");
    // All emulator listeners and Functions readiness are also required by the
    // existing startup verifier immediately before this real Chromium launch.
    fs.writeFileSync("job_logs/pilot-runtime.json", JSON.stringify({
        status: "passed", node: process.version, java: javaVersion[1], playwrightVersion: pinned,
        browserVersion, chromiumRevision: expected.revision,
        executable: chromium.executablePath(), emulatorHost: "127.0.0.1",
        os: fs.readFileSync("/etc/os-release", "utf8"),
    }, null, 2) + "\n");
})().catch(() => {
    // Browser/startup errors may contain service output; retain only a fixed failure.
    console.error("Pilot runtime compatibility/readiness verification failed");
    process.exitCode = 1;
});
