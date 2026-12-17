/**
 * Run only in the isolated, no-egress Jammy installer regression container.
 * Local Release files and packages are authenticated by native APT and gpgv.
 */
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const primary = "127.0.0.1:18084";
const fallback = "127.0.0.1:18085";
const security = "security.ubuntu.com:18086";
const dependency = "outliner-signed-refresh-probe";
const root = fs.mkdtempSync("/tmp/outliner-signed-refresh-");
const installer = "/usr/local/bin/install-test-container-os-packages";
const source = "/etc/apt/sources.list";
const parts = "/etc/apt/sources.list.d";
const keyring = "/usr/share/keyrings/outliner-signed-refresh.gpg";
const receipt = "/usr/share/outliner-signed-refresh/receipt";
const architecture = execFileSync("dpkg", ["--print-architecture"], { encoding: "utf8" }).trim();
const responses = new Map();
let failure = "security";
let requests = [];

function write(filename, content) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    execFileSync("tee", [filename], { input: content, stdio: ["pipe", "ignore", "inherit"] });
}

function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

function record(url, bytes) {
    responses.set(url, Buffer.from(bytes));
}

function prepareRepositories() {
    fs.chmodSync(root, 0o755);
    const gpgHome = path.join(root, "gnupg");
    fs.mkdirSync(gpgHome, { mode: 0o700 });
    const gpgArgs = ["--homedir", gpgHome, "--batch", "--yes", "--passphrase", ""];
    execFileSync("gpg", [
        ...gpgArgs,
        "--quick-generate-key",
        "Outliner Jammy refresh fixture <fixture@example.invalid>",
        "rsa2048",
        "sign",
        "0",
    ]);
    write(keyring, execFileSync("gpg", [...gpgArgs, "--export"]));
    const control = "Package: " + dependency + "\nVersion: 1\nArchitecture: all\n"
        + "Maintainer: Outliner test <fixture@example.invalid>\nDescription: signed acquisition probe\n";
    const packageRoot = path.join(root, "package");
    write(path.join(packageRoot, "DEBIAN/control"), control);
    write(path.join(packageRoot, receipt), "authenticated fixture payload\n");
    const deb = path.join(root, "probe.deb");
    const buildOptions = [];
    if (process.argv[2] === "progress") {
        // Keep each chunk large enough to reach the archive cache during transfer.
        write(path.join(packageRoot, receipt + ".data"), Buffer.alloc(19 * 32768));
        buildOptions.push("-Znone");
    }
    execFileSync("dpkg-deb", [...buildOptions, "--build", packageRoot, deb]);
    const payload = fs.readFileSync(deb);
    record("/ubuntu/pool/probe.deb", payload);
    const packages = control + "Filename: pool/probe.deb\nSize: " + payload.length
        + "\nSHA256: " + sha256(payload) + "\n\n";
    for (const [suite, components] of [["jammy", ["main", "universe"]], ["jammy-security", ["universe"]]]) {
        const base = "/ubuntu/dists/" + suite + "/";
        const hashes = [];
        for (const component of components) {
            const index = component + "/binary-" + architecture + "/Packages";
            const data = Buffer.from(
                component === "main" ? packages : packages.replace(dependency, dependency + "-" + suite),
            );
            record(base + index, data);
            hashes.push(" " + sha256(data) + " " + data.length + " " + index);
        }
        const release = [
            "Origin: Outliner signed regression",
            "Label: Jammy acquisition fixture",
            "Suite: " + suite,
            "Codename: " + suite,
            "Date: " + new Date().toUTCString(),
            "Valid-Until: " + new Date(Date.now() + 86400000).toUTCString(),
            "Architectures: " + architecture,
            "Components: " + components.join(" "),
            "SHA256:",
            ...hashes,
            "",
        ].join("\n");
        const file = path.join(root, suite + "-Release");
        write(file, release);
        execFileSync("gpg", [...gpgArgs, "--output", file + ".signed", "--clearsign", file]);
        record(base + "InRelease", fs.readFileSync(file + ".signed"));
    }
}

function listen(endpoint) {
    const server = http.createServer((request, response) => {
        const requested = request.url;
        const data = failure === "progress" && endpoint === fallback ? undefined : responses.get(requested);
        const unavailable = failure === "security" && endpoint === security
                && requested.includes("/jammy-security/universe/") && requested.endsWith("/Packages")
            || failure === "primary" && endpoint === primary
                && requested.includes("/jammy/universe/") && requested.endsWith("/Packages");
        if (requested.endsWith(".deb") && (failure === "outage" || failure === "recover" && endpoint === primary)) {
            requests.push({ endpoint, requested, result: "stalled" });
            console.log("SIGNED_APT_STALL", endpoint, requested);
            return; // Accept the request but withhold headers until APT disconnects.
        }
        const result = unavailable ? "interrupted" : data ? "served" : "absent";
        requests.push({ endpoint, requested, result });
        console.log("SIGNED_APT_REQUEST " + endpoint + " " + requested + " " + result);
        if (unavailable) {
            // Close before headers. Jammy's default APT treats this native
            // connection failure as transient and can still exit zero.
            request.socket.destroy();
            return;
        }
        if (!data) {
            response.writeHead(404).end();
            return;
        }
        response.writeHead(200, { "Content-Length": data.length });
        if (failure === "progress" && endpoint === primary && requested.endsWith(".deb")) {
            // Send real signed-index payload bytes throughout an 18-second transfer.
            const started = performance.now();
            let sent = 0;
            const send = () => {
                const end = Math.min(sent + Math.ceil(data.length / 19), data.length);
                response.write(data.subarray(sent, end));
                sent = end;
                const elapsed = performance.now() - started;
                console.log("SIGNED_APT_PROGRESS", sent, data.length, Math.round(elapsed));
                if (sent === data.length) {
                    requests.push({ endpoint, requested, result: "complete", elapsed, sent });
                    response.end();
                }
            };
            const timer = setInterval(send, 1000);
            response.once("close", () => clearInterval(timer));
            send();
            return;
        }
        response.end(data);
    });
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(Number(endpoint.split(":")[1]), "127.0.0.1", () => resolve(server));
    });
}

function configure({ archiveHost = primary, deb822 = false } = {}) {
    for (const filename of fs.readdirSync(parts)) {
        if (filename.endsWith(".list") || filename.endsWith(".sources")) fs.unlinkSync(path.join(parts, filename));
    }
    const option = "[signed-by=" + keyring + "]";
    const archiveLine = "deb " + option + " http://" + archiveHost + "/ubuntu/ jammy main universe\n";
    const securityLine = "deb " + option + " http://" + security + "/ubuntu/ jammy-security universe\n";
    const comments = "# deb http://" + primary + "/ubuntu/ jammy main\n";
    write(source, comments + (deb822 ? "" : archiveLine) + securityLine);
    if (deb822) {
        write(path.join(parts, "jammy.sources"), [
            "Types: deb",
            "URIs: http://" + archiveHost + "/ubuntu/",
            "Suites: jammy",
            "Components: main universe",
            "Signed-By: " + keyring,
            "",
            "Types: deb",
            "Enabled: no",
            "URIs: http://" + primary + "/disabled/",
            "Suites: jammy",
            "Components: main",
            "Signed-By: " + keyring,
            "",
        ].join("\n"));
    }
    fs.rmSync("/var/lib/apt/lists", { recursive: true, force: true });
    fs.mkdirSync("/var/lib/apt/lists", { recursive: true });
    execFileSync("apt-get", ["clean"]);
    requests = [];
    return { comments, archiveLine, securityLine };
}

function run(name, command, args, options = {}) {
    console.log("SIGNED_APT_CASE_BEGIN " + name);
    const started = performance.now();
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            env: {
                ...process.env,
                LC_ALL: "C",
                DEBIAN_FRONTEND: "noninteractive",
                APT_PRIMARY_HOST: primary,
                APT_FALLBACK_HOST: fallback,
                APT_ACQUISITION_BUDGET_SECONDS: "35",
                APT_ACQUISITION_SHUTDOWN_GRACE_SECONDS: "5",
                ...options,
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        const lines = [];
        for (const stream of [child.stdout, child.stderr]) {
            stream.on("data", bytes => {
                process.stdout.write(bytes);
                lines.push(bytes);
            });
        }
        child.on("error", reject);
        child.on("close", (code, signal) => {
            const elapsed = Math.ceil(performance.now() - started);
            console.log(
                "SIGNED_APT_NATIVE_EXIT case=" + name + " exit=" + code + " signal=" + signal + " elapsed-ms="
                    + elapsed,
            );
            resolve({ code, signal, elapsed, text: Buffer.concat(lines).toString() });
        });
    });
}

function requireRequest(endpoint, suffix, result) {
    assert.ok(
        requests.some(row => row.endpoint === endpoint && row.requested.endsWith(suffix) && row.result === result),
        "Missing " + result + " native request from " + endpoint + " for " + suffix,
    );
}

function assertNoInstallation(result) {
    assert.equal(result.signal, null);
    assert.equal(result.code, 1);
    assert.ok(result.elapsed < 40000, "Installer must complete within its one budget plus grace");
    assert.doesNotMatch(result.text, /APT package installation attempt:|APT fetch succeeded:|exceeded its/);
    assert.equal(requests.some(row => row.requested.endsWith(".deb")), false);
    assert.equal(fs.existsSync(receipt), false);
}

function assertSuccessfulInstall(result, endpoint, attempts = 1) {
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
    assert.equal((result.text.match(/APT package installation attempt:/g) ?? []).length, attempts);
    requireRequest(endpoint, "/pool/probe.deb", "served");
    assert.equal(fs.readFileSync(receipt, "utf8"), "authenticated fixture payload\n");
    const status = execFileSync("dpkg-query", ["-W", "-f=${db:Status-Status}", dependency], { encoding: "utf8" });
    assert.equal(status, "installed");
    console.log("SIGNED_APT_REQUIRED_PACKAGE_VERIFIED " + dependency);
}

async function exercise() {
    const { comments, securityLine } = configure();
    assert.equal(process.env.APT_CONFIG, undefined, "Default probe must not inherit a fixture override");
    const config = execFileSync("apt-config", ["dump"], { encoding: "utf8" });
    assert.doesNotMatch(config, /APT::Update::Error-Mode\s+"any"/i);
    console.log("SIGNED_APT_DEFAULT_REFRESH_POLICY_VERIFIED");
    const baseline = await run("default-partial", "apt-get", ["update"]);
    assert.equal(baseline.signal, null);
    assert.equal(baseline.code, 0);
    assert.match(baseline.text, /Get:\d+ http:\/\/127\.0\.0\.1:18084\/ubuntu jammy\/main .* Packages/);
    assert.match(baseline.text,
        /Err:\d+ http:\/\/security\.ubuntu\.com:18086\/ubuntu jammy-security\/universe .* Packages/);
    assert.match(baseline.text, /Some index files failed to download/);
    requireRequest(primary, "/jammy/main/binary-" + architecture + "/Packages", "served");
    requireRequest(security, "/jammy-security/universe/binary-" + architecture + "/Packages", "interrupted");
    console.log("SIGNED_APT_DEFAULT_PARTIAL_ZERO_VERIFIED");

    configure();
    const rejected = await run("production-partial", installer, [dependency]);
    assertNoInstallation(rejected);
    assert.ok(rejected.text.includes("APT fetch failure: primary host " + primary + "; stage=refresh native-exit=100"));
    assert.ok(
        rejected.text.includes("APT fetch failure: fallback host " + fallback + "; stage=refresh native-exit=100"),
    );
    assert.ok(rejected.text.includes("APT package acquisition exhausted the bounded primary and fallback attempts."));
    assert.equal((rejected.text.match(/APT archive host rewrite:/g) ?? []).length, 1);
    requireRequest(primary, "/jammy/main/binary-" + architecture + "/Packages", "served");
    requireRequest(fallback, "/jammy/main/binary-" + architecture + "/Packages", "served");
    requireRequest(security, "/jammy-security/universe/binary-" + architecture + "/Packages", "interrupted");
    const rewritten = fs.readFileSync(source, "utf8");
    assert.ok(rewritten.includes(comments) && rewritten.includes(securityLine));
    assert.ok(rewritten.includes("http://" + fallback + "/ubuntu/ jammy main universe"));
    console.log("SIGNED_APT_STRICT_PARTIAL_REJECTED_NO_INSTALL");

    for (const [name, options] of [
        ["absent-primary", { APT_PRIMARY_HOST: primary }],
        ["disabled-primary", { APT_PRIMARY_HOST: primary }],
        ["unchanged-primary", { APT_FALLBACK_HOST: primary }],
    ]) {
        // The configured primary appears only in a comment or disabled stanza.
        const deb822 = name === "disabled-primary";
        configure({ archiveHost: name === "unchanged-primary" ? primary : fallback, deb822 });
        const before = fs.readFileSync(source, "utf8");
        const deb822Path = path.join(parts, "jammy.sources");
        const extraBefore = deb822 ? fs.readFileSync(deb822Path, "utf8") : undefined;
        const hidden = path.join(parts, ".hidden.list");
        const hiddenDeclaration = "deb http://" + primary + "/ubuntu/ jammy main\n";
        write(hidden, hiddenDeclaration);
        const result = await run(name, installer, [dependency], options);
        assertNoInstallation(result);
        assert.match(result.text, /APT source selection unchanged; no fallback attempted/);
        assert.doesNotMatch(result.text, /APT archive host rewrite:|APT fetch attempt: fallback host/);
        assert.equal(fs.readFileSync(source, "utf8"), before);
        if (deb822) assert.equal(fs.readFileSync(deb822Path, "utf8"), extraBefore);
        assert.equal(fs.readFileSync(hidden, "utf8"), hiddenDeclaration);
        console.log("SIGNED_APT_UNCHANGED_SOURCE_REJECTED " + name);
    }

    failure = "none";
    configure();
    const valid = await run("production-valid", installer, [dependency]);
    assertSuccessfulInstall(valid, primary);
    assert.ok(valid.text.includes("APT fetch succeeded: primary host " + primary));
    assert.doesNotMatch(valid.text, /APT archive host rewrite:|APT fetch attempt: fallback host/);
    execFileSync("dpkg", ["--purge", dependency]);
    assert.equal(fs.existsSync(receipt), false);

    failure = "primary";
    configure({ deb822: true });
    const recovered = await run("production-fallback", installer, [dependency]);
    assertSuccessfulInstall(recovered, fallback);
    assert.ok(
        recovered.text.includes("APT fetch failure: primary host " + primary + "; stage=refresh native-exit=100"),
    );
    assert.ok(recovered.text.includes("APT fetch succeeded: fallback host " + fallback));
    assert.doesNotMatch(recovered.text,
        /APT package installation attempt: primary host|APT fetch succeeded: primary host/);
    assert.equal((recovered.text.match(/APT archive host rewrite:/g) ?? []).length, 1);
    assert.equal(fs.readFileSync(source, "utf8"), comments + securityLine);
    const deb822 = fs.readFileSync(path.join(parts, "jammy.sources"), "utf8");
    assert.ok(deb822.includes("URIs: http://" + fallback + "/ubuntu/"));
    assert.ok(deb822.includes("URIs: http://" + primary + "/disabled/"));
    console.log("SIGNED_APT_FALLBACK_INSTALL_VERIFIED");
}

async function packageCase(mode) {
    configure();
    failure = mode === "baseline" ? "recover" : mode;
    const result = await run(mode, installer, [dependency], { APT_ACQUISITION_BUDGET_SECONDS: "25" });
    assert.equal(result.signal, null);
    const firstPackage = requests.findIndex(row => row.requested.endsWith(".deb"));
    assert.ok(firstPackage > 0);
    for (const [endpoint, component] of [[primary, "main"], [security, "universe"]]) {
        assert.ok(
            requests.slice(0, firstPackage).some(row =>
                row.endpoint === endpoint && row.result === "served"
                && row.requested.endsWith("/" + component + "/binary-" + architecture + "/Packages")
            ),
        );
    }
    if (mode === "progress") {
        assertSuccessfulInstall(result, primary);
        const complete = requests.find(row => row.result === "complete");
        assert.ok(complete && complete.elapsed > 15000 && result.elapsed < 25000);
        assert.equal(complete.sent, responses.get("/ubuntu/pool/probe.deb").length);
        assert.equal(requests.some(row => row.endpoint === fallback), false);
        assert.ok(result.text.includes("APT fetch succeeded: primary host " + primary));
        assert.doesNotMatch(result.text, /APT archive host rewrite:|APT fetch attempt: fallback host/);
        return;
    }
    requireRequest(primary, "/pool/probe.deb", failure === "control" ? "served" : "stalled");
    if (mode === "recover" || mode === "outage") {
        requireRequest(fallback, "/pool/probe.deb", mode === "recover" ? "served" : "stalled");
        assert.ok(
            result.text.includes(
                "APT package installation failure: primary host " + primary + "; stage=download exit=124",
            ),
        );
    } else {
        assert.equal(requests.some(row => row.endpoint === fallback), false);
    }
    if (mode === "control" || mode === "recover") {
        assert.ok(result.elapsed < 25000);
        assertSuccessfulInstall(result, mode === "control" ? primary : fallback, mode === "control" ? 1 : 2);
        return;
    }
    assert.equal(result.code, 1);
    assert.ok(result.elapsed >= 25000 && result.elapsed < 31000);
    assert.equal(fs.existsSync(receipt), false);
    assert.doesNotMatch(
        execFileSync("dpkg-query", ["-W", "-f=${Package}\n"], { encoding: "utf8" }),
        new RegExp("^" + dependency + "$", "m"),
    );
    assert.match(result.text, /exceeded its 25-second aggregate budget/);
    if (mode === "outage") assert.ok(result.text.includes("stage=install source=fallback host " + fallback));
    console.log("SIGNED_APT_DEADLINE_VERIFIED", mode);
    process.exitCode = result.code;
}

async function main() {
    assert.equal(process.getuid(), 0);
    assert.match(fs.readFileSync("/etc/os-release", "utf8"), /VERSION_CODENAME=jammy/);
    const servers = [];
    try {
        prepareRepositories();
        if (process.argv[2] === "prepare-missing") {
            // The installer discards cached lists, so retain the signed repository itself.
            configure();
            for (const [url, data] of responses) write("/srv" + url, data);
            write(source, "deb [signed-by=" + keyring + "] file:/srv/ubuntu jammy main\n");
            execFileSync("apt-get", ["-o", "APT::Update::Error-Mode=any", "update"], { stdio: "inherit" });
            const catalog = execFileSync("apt-cache", ["dumpavail"], { encoding: "utf8" });
            assert.deepEqual(catalog.match(/^Package: .*$/gm), ["Package: " + dependency]);
            execFileSync("apt-get", ["--simulate", "install", dependency], { stdio: "inherit" });
            return;
        }
        for (const endpoint of [primary, fallback, security]) servers.push(await listen(endpoint));
        if (["baseline", "control", "progress", "recover", "outage"].includes(process.argv[2])) {
            await packageCase(process.argv[2]);
            return;
        }
        await exercise();
        console.log("SIGNED_APT_REFRESH_REGRESSION_PASSED");
    } finally {
        for (const server of servers) server.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
