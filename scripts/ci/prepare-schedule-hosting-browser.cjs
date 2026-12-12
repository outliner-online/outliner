#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

async function prepare(env = process.env) {
    const browserRoot = env.PLAYWRIGHT_BROWSERS_PATH;
    if (!browserRoot) {
        throw new Error(
            "PLAYWRIGHT_BROWSERS_PATH is not set; install the locked Chromium runtime or select its browser directory",
        );
    }

    const playwright = require(path.join(root, "client/node_modules/playwright"));
    const executable = playwright.chromium.executablePath();
    const relative = path.relative(path.resolve(browserRoot), path.resolve(executable));
    if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.existsSync(executable)) {
        throw new Error(
            `locked Playwright Chromium is missing from PLAYWRIGHT_BROWSERS_PATH=${browserRoot} (expected ${executable})`,
        );
    }

    let browser;
    try {
        browser = await playwright.chromium.launch({ executablePath: executable, headless: true });
        const page = await browser.newPage();
        await page.setContent("<p>schedule-browser-ready</p>");
        if (await page.textContent("p") !== "schedule-browser-ready") {
            throw new Error("headless page probe returned an unexpected result");
        }
        return { executable, version: browser.version() };
    } catch (error) {
        throw new Error(`Chromium at ${executable} could not launch headlessly: ${error.message}`);
    } finally {
        await browser?.close();
    }
}

if (require.main === module) {
    prepare().then(result => {
        process.stdout.write(`${JSON.stringify(result)}\n`);
    }).catch(error => {
        console.error(`Schedule Hosting browser preparation failed: ${error.message}`);
        console.error(
            "Install the locked Chromium build in the prebuilt E2E runtime, or set PLAYWRIGHT_BROWSERS_PATH to that build, then retry.",
        );
        process.exitCode = 1;
    });
}

module.exports = { prepare };
