const fs = require("node:fs");
const path = require("node:path");

// Only Firefox browser subprocesses in the prebuilt job need a different HOME.
// Never change process.env: npm, Firebase, Node and their caches retain HOME.
function firefoxLaunchOptions(environment = process.env) {
    if (environment.E2E_BROWSER !== "firefox" || !environment.E2E_RUNTIME_IMAGE) return {};
    if (!/^ghcr\.io\/outliner-online\/outliner@sha256:[a-f0-9]{64}$/.test(environment.E2E_RUNTIME_IMAGE)) {
        throw new Error("Invalid prebuilt Firefox runtime identity");
    }
    if (!environment.RUNNER_TEMP || !path.isAbsolute(environment.RUNNER_TEMP)) {
        throw new Error("Prebuilt Firefox requires job-local RUNNER_TEMP");
    }
    // mkdtemp creates a new 0700 directory owned by the actual process uid,
    // including root in a job container whose inherited /github/home is not root-owned.
    const home = fs.mkdtempSync(path.join(environment.RUNNER_TEMP, "e2e-firefox-home-"));
    const info = fs.lstatSync(home);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
        throw new Error("Firefox HOME must be private and owned by the process");
    }
    const env = Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== undefined));
    return { env: { ...env, HOME: home } };
}
module.exports = { firefoxLaunchOptions };
