const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const client = path.resolve(__dirname, "../../client");
const modules = path.join(client, "node_modules");

async function prepare() {
    const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (!root || !path.isAbsolute(root) || /[\r\n]/.test(root)) {
        throw new Error("an absolute PLAYWRIGHT_BROWSERS_PATH is required");
    }
    for (const key of [
        "PLAYWRIGHT_DOWNLOAD_HOST",
        "PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST",
        "PLAYWRIGHT_FFMPEG_DOWNLOAD_HOST",
        "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE",
        "PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS",
    ]) {
        if (process.env[key]) throw new Error(`unexpected browser installation override: ${key}`);
    }
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error("TLS verification is required");

    const lock = require(path.join(client, "package-lock.json"));
    for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
        const installed = require(path.join(modules, name, "package.json"));
        if (installed.version !== lock.packages[`node_modules/${name}`]?.version) {
            throw new Error(`${name} does not match client/package-lock.json`);
        }
    }
    const { browsers } = require(path.join(modules, "playwright-core/browsers.json"));
    const build = browsers.find(entry => entry.name === "chromium");
    if (!build?.revision || !build.browserVersion) throw new Error("missing locked Chromium descriptor");

    // Use only the client SDK installed by npm ci. No host package refresh or system browser fallback.
    execFileSync(process.execPath, [path.join(modules, "playwright/cli.js"), "install", "--no-shell", "chromium"], {
        cwd: client,
        stdio: "inherit",
        timeout: 300_000,
    });
    const { chromium } = require(path.join(modules, "playwright"));
    const executable = chromium.executablePath();
    const expected = path.join(root, `chromium-${build.revision}`) + path.sep;
    if (
        !executable.startsWith(expected) || !fs.existsSync(executable) || fs.realpathSync(executable) !== executable
        || !fs.statSync(executable).isFile()
    ) {
        throw new Error(`missing or unexpected locked Chromium executable: ${executable}`);
    }
    fs.accessSync(executable, fs.constants.X_OK);

    const browser = await chromium.launch({ executablePath: executable, headless: true, timeout: 30_000 });
    try {
        if (browser.version() !== build.browserVersion) throw new Error("Chromium version differs from locked build");
        const page = await browser.newPage();
        await page.setContent("<p>compose-ready</p>");
        if (await page.textContent("p") !== "compose-ready") throw new Error("Chromium page probe failed");
    } finally {
        await browser.close();
    }
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `chromium=${executable}\n`);
    console.log(`Verified Compose Chromium ${build.browserVersion} (revision ${build.revision}): ${executable}`);
}

prepare().catch(error => {
    console.error(`Compose Chromium setup failed before the recovery suite: ${error.message}`);
    process.exitCode = 1;
});
