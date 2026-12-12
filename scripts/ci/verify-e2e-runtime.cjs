// No application dependency may resolve from /cache in the published image.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { firefoxLaunchOptions } = require("./firefox-browser-home.cjs");
const root = path.resolve(__dirname, "../..");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

function manifestGate(manifest, env = process.env) {
    assert(manifest.schema === 1 && /^ghcr\.io\/outliner-online\/outliner@sha256:[a-f0-9]{64}$/.test(manifest.image),
        "Invalid runtime manifest");
    assert(env.E2E_RUNTIME_IMAGE === manifest.image, "Runtime image does not match reviewed manifest");
    assert(process.platform === manifest.platform && process.arch === manifest.architecture,
        "Unsupported runtime platform");
    assert(Number(process.versions.node.split(".")[0]) === manifest.nodeMajor, "Runtime requires Node 22");
    assert(!env.NODE_PATH, "NODE_PATH must not resolve image app dependencies");
    assert(env.PLAYWRIGHT_BROWSERS_PATH === manifest.browserRoot, "Unexpected browser root");
    for (
        const name of ["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", "PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH",
            "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE"]
    ) {
        assert(!env[name], "Browser executable overrides are forbidden");
    }
}

function browserMetadata(manifest, browserName) {
    const core = path.join(root, "client/node_modules/playwright-core");
    const registry = require(path.join(core, "lib/coreBundle.js")).registry.registry;
    const entry = registry.findExecutable(browserName === "chromium" ? "chromium-headless-shell" : "firefox");
    const descriptors = read(path.join(core, "browsers.json")).browsers;
    const descriptor = descriptors.find(item => item.name === entry.name);
    const executable = entry.executablePath();
    const revision = descriptor.revisionOverrides?.[manifest.browserPlatform]
        || descriptor.revision;
    assert(executable.startsWith(`${manifest.browserRoot}/`) && executable.includes(`-${revision}/`),
        "Browser revision/path mismatch");
    assert(fs.existsSync(executable), "Locked browser executable is missing");
    return { executable, revision, descriptor };
}

function resolvedManifest(contract, env = process.env) {
    const resolution = JSON.parse(env.E2E_RUNTIME_RESOLUTION || "null");
    assert(resolution && typeof resolution.bootstrap === "boolean", "Missing trusted runtime resolution");
    assert(/^ghcr\.io\/outliner-online\/outliner@sha256:[a-f0-9]{64}$/.test(resolution.image),
        "Invalid resolved digest");
    assert(/^[a-f0-9]{40}$/.test(resolution.sourceCommit) && /^[1-9][0-9]*$/.test(resolution.buildRun),
        "Invalid runtime provenance");
    if (resolution.admission === true) {
        const producer = "outliner-online/outliner/.github/workflows/e2e-runtime.yml@refs/heads/main";
        assert(["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME)
            && env.GITHUB_REF === "refs/heads/main"
            && env.GITHUB_REPOSITORY === "outliner-online/outliner" && env.GITHUB_WORKFLOW_REF === producer
            && resolution.producerWorkflow === producer && resolution.sourceCommit === env.GITHUB_SHA
            && resolution.buildRun === env.GITHUB_RUN_ID && resolution.buildRunAttempt === env.GITHUB_RUN_ATTEMPT
            && /^[1-9][0-9]*$/.test(resolution.buildRunAttempt) && resolution.bootstrap === false,
            "Untrusted runtime admission context");
    } else if (resolution.bootstrap) assert(resolution.image === contract.image, "Invalid bootstrap digest");
    else assert(/^sha256:[a-f0-9]{64}$/.test(resolution.pointerDigest), "Missing verified pointer digest");
    return { ...contract, ...resolution };
}

async function verify() {
    const contract = read(path.join(root, ".github/container/e2e-runtime.json"));
    const manifest = resolvedManifest(contract);
    manifestGate(manifest);
    const os = fs.readFileSync("/etc/os-release", "utf8");
    assert(/^ID=ubuntu$/m.test(os) && /^VERSION_ID="22.04"$/m.test(os), "Runtime OS mismatch");
    if (process.argv.includes("--manifest")) return;
    const javaSettings = require("node:child_process").spawnSync("java", ["-version"], { encoding: "utf8" });
    assert(javaSettings.status === 0 && new RegExp(`version "${manifest.javaMajor}[.\\"]`).test(javaSettings.stderr),
        "Runtime requires Java 21");
    const browserName = process.env.E2E_BROWSER;
    assert(["chromium", "firefox"].includes(browserName), "Unsupported browser");
    assert(!fs.existsSync(path.join(root, ".playwright-chromium-path")), "Chromium fallback marker is forbidden");
    const lock = read(path.join(root, "client/package-lock.json"));
    const expected = lock.packages["node_modules/@playwright/test"].version;
    for (const pkg of ["@playwright/test", "playwright", "playwright-core"]) {
        assert(read(path.join(root, "client/node_modules", pkg, "package.json")).version === expected,
            `Locked Playwright mismatch: ${pkg}`);
    }
    // This CLI is installed from the current PR's ordinary lockfile. Browser
    // revision updates are supported; OS repair/install-deps is never invoked.
    execFileSync(process.execPath, [path.join(root, "client/node_modules/playwright/cli.js"), "install", browserName], {
        stdio: "inherit",
        env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "0" },
    });
    const { executable, revision, descriptor } = browserMetadata(manifest, browserName);
    const sdk = require(path.join(root, "client/node_modules/playwright"));
    const browser = await sdk[browserName].launch({
        headless: true,
        ...(browserName === "firefox" ? firefoxLaunchOptions() : {}),
    });
    try {
        assert(browser.version() === descriptor.browserVersion, "Launched browser version mismatch");
        const page = await browser.newPage();
        await page.setContent("<p>runtime-ready</p>");
        assert(await page.textContent("p") === "runtime-ready", "Browser runtime probe failed");
        fs.writeFileSync(path.join(root, `job_logs/prebuilt-runtime-${browserName}.json`), JSON.stringify({
            image: manifest.image,
            sourceCommit: manifest.sourceCommit,
            buildRun: manifest.buildRun,
            playwrightVersion: expected,
            browser: browserName,
            revision,
            version: browser.version(),
            executable,
            commit: process.env.GITHUB_SHA,
            runId: process.env.GITHUB_RUN_ID,
            runAttempt: process.env.GITHUB_RUN_ATTEMPT,
            status: "verified",
        }, null, 2) + "\n");
    } finally {
        await browser.close();
    }
}
module.exports = { manifestGate, browserMetadata, resolvedManifest };
if (require.main === module) {
    verify().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
