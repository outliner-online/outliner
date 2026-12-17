// Fixture-only preparation evidence. Browser success always comes from a real launch.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const root = "/fixture";
const prepared = "/prepared";
const receipt = path.join(prepared, "manifest.json");
const contractFiles = [
    "client/package-lock.json",
    "scripts/common-functions.sh",
    "scripts/ci/ubuntu_mirror_download.py",
    "scripts/ci/mirror-browser-packages.cjs",
];
const digest = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const walk = directory =>
    fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const file = path.join(directory, entry.name);
        return entry.isDirectory() ? walk(file) : entry.isFile() ? [file] : [];
    }).sort();
function locked() {
    const lock = JSON.parse(fs.readFileSync(path.join(root, "client/package-lock.json"), "utf8"));
    const version = lock.packages["node_modules/@playwright/test"].version;
    for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
        if (require(path.join(root, "client/node_modules", name, "package.json")).version !== version) {
            throw new Error("locked Playwright package mismatch");
        }
    }
    return version;
}
function record() {
    const files = [...walk(path.join(prepared, "debs")), ...walk(path.join(prepared, "browsers")),
        ...walk(path.join(prepared, "lists")), path.join(prepared, "packages.txt")];
    if (!files.some(file => file.endsWith(".deb"))) throw new Error("prepared package bytes are absent");
    const record = {
        version: 1,
        playwright: locked(),
        contracts: Object.fromEntries(contractFiles.map(file => [file, digest(path.join(root, file))])),
        files: Object.fromEntries(files.map(file => [path.relative(prepared, file), digest(file)])),
    };
    fs.writeFileSync(receipt, JSON.stringify(record) + "\n");
    console.log("PREPARED_INPUTS_RECORDED playwright=" + record.playwright + " files=" + files.length);
}
function verify(checkoutLock) {
    if (checkoutLock && digest(checkoutLock) !== digest(path.join(root, "client/package-lock.json"))) {
        throw new Error("fixture lockfile mismatch");
    }
    const os = fs.readFileSync("/etc/os-release", "utf8");
    if (!/^ID=ubuntu$/m.test(os) || !/^VERSION_CODENAME=resolute$/m.test(os)) {
        throw new Error("fixture OS mismatch");
    }
    const record = JSON.parse(fs.readFileSync(receipt, "utf8"));
    if (record.version !== 1 || record.playwright !== locked()) throw new Error("prepared identity mismatch");
    for (const file of contractFiles) {
        if (record.contracts[file] !== digest(path.join(root, file))) {
            throw new Error("prepared contract mismatch: " + file);
        }
    }
    const actual = [...walk(path.join(prepared, "debs")), ...walk(path.join(prepared, "browsers")),
        ...walk(path.join(prepared, "lists")), path.join(prepared, "packages.txt")]
        .map(file => path.relative(prepared, file)).sort();
    if (JSON.stringify(actual) !== JSON.stringify(Object.keys(record.files).sort())) {
        throw new Error("prepared file set mismatch");
    }
    for (const file of actual) {
        if (record.files[file] !== digest(path.join(prepared, file))) {
            throw new Error("prepared bytes mismatch: " + file);
        }
    }
    console.log("PREPARED_INPUTS_VERIFIED playwright=" + record.playwright);
}
async function probe(name) {
    if (!["chromium", "firefox"].includes(name)) throw new Error("unsupported prepared browser");
    const version = locked();
    const browserType = require(path.join(root, "client/node_modules/playwright"))[name];
    const executable = browserType.executablePath();
    if (!executable.startsWith(path.join(prepared, "browsers") + path.sep)) {
        throw new Error("unexpected effective browser cache");
    }
    const browser = await browserType.launch({ headless: true, executablePath: executable, timeout: 15000 });
    try {
        const page = await browser.newPage();
        await page.setContent("<title>prepared fixture runtime</title>");
        if (await page.title() !== "prepared fixture runtime") throw new Error("prepared browser operation failed");
        console.log(
            "PREPARED_BROWSER_EXECUTED "
                + JSON.stringify({
                    browser: name,
                    playwright: version,
                    executable,
                    cache: process.env.PLAYWRIGHT_BROWSERS_PATH,
                    version: browser.version(),
                }),
        );
    } finally {
        await browser.close();
    }
}
async function main() {
    const [mode, browser] = process.argv.slice(2);
    if (mode === "record") record();
    else if (mode === "verify") verify(browser);
    else if (mode === "probe") await probe(browser);
    else if (mode === "break") {
        const executable = require(path.join(root, "client/node_modules/playwright"))[browser].executablePath();
        if (!executable.startsWith(path.join(prepared, "browsers") + path.sep)) {
            throw new Error("unexpected effective browser cache");
        }
        fs.chmodSync(executable, 0o000);
        console.log("PREPARED_BROWSER_MADE_UNUSABLE cache-present=" + fs.existsSync(path.join(prepared, "browsers")));
    } else throw new Error("unknown preparation command");
}
main().catch(error => {
    console.error("FIXTURE_PROVISIONING_FAILURE " + error.message);
    process.exitCode = 80;
});
