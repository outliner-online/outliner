// Runs inside the exact candidate digest, with no network and a read-only SDK.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
async function main() {
    const check = (ok, message) => {
        if (!ok) throw new Error(message);
    };
    check(!fs.existsSync("/cache") && !fs.existsSync("/github/workspace/node_modules"), "Image contains app cache");
    const java = spawnSync("java", ["-version"], { encoding: "utf8" });
    check(java.status === 0 && /version "21[."]/.test(java.stderr), "Java 21 required");
    const listeners = spawnSync("ss", ["-H", "-ltn"], { encoding: "utf8" });
    check(listeners.status === 0, "ss listener inspection required");
    const sdkPath = "/probe/node_modules/playwright";
    const sdk = require(sdkPath);
    const version = require(path.join(sdkPath, "package.json")).version;
    check(version === process.env.PLAYWRIGHT_VERSION, "SDK version mismatch");
    const core = "/probe/node_modules/playwright-core";
    const descriptors = require(path.join(core, "browsers.json")).browsers;
    const { registry } = require(path.join(core, "lib/coreBundle.js")).registry;
    const engines = [];
    for (const name of ["chromium", "firefox"]) {
        const entry = registry.findExecutable(name === "chromium" ? "chromium-headless-shell" : name);
        const descriptor = descriptors.find(d => d.name === entry.name);
        const revision = descriptor.revisionOverrides?.["ubuntu22.04-x64"] || descriptor.revision;
        check(
            entry.executablePath().startsWith("/ms-playwright/")
                && entry.executablePath().includes("-" + revision + "/"),
            "Revision mismatch",
        );
        const browser = await sdk[name].launch({ headless: true });
        try {
            check(browser.version() === descriptor.browserVersion, "Browser version mismatch");
            const page = await browser.newPage();
            await page.setContent("<p>runtime-ready</p>");
            check(await page.textContent("p") === "runtime-ready", "Render failed");
            engines.push({ name, revision, version: browser.version(), status: "passed" });
        } finally {
            await browser.close();
        }
    }
    fs.writeFileSync("/evidence/proof.json",
        JSON.stringify({
            image: process.env.E2E_CANDIDATE_IMAGE,
            sourceCommit: process.env.GITHUB_SHA,
            buildRun: process.env.GITHUB_RUN_ID,
            buildRunAttempt: process.env.GITHUB_RUN_ATTEMPT,
            producerWorkflow: process.env.GITHUB_WORKFLOW_REF,
            playwrightVersion: version,
            engines,
        }));
}
main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
