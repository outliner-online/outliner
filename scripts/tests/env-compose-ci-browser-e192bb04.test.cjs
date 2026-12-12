const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);

const root = path.resolve(__dirname, "../..");
const entry = path.join(root, "scripts/ci/compose-browser.cjs");
const { browsers } = require(path.join(root, "client/node_modules/playwright-core/browsers.json"));
const { chromium } = require(path.join(root, "client/node_modules/playwright"));

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-browser-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return {
        ...process.env,
        GITHUB_OUTPUT: path.join(dir, "output"),
        COMPOSE_CI_PROGRESS: path.join(dir, "progress.json"),
    };
}

test("controlled Microsoft InRelease HTTP 403 does not block the locked Compose browser entry", async t => {
    const env = fixture(t);
    const dir = path.dirname(env.GITHUB_OUTPUT);
    const host = "packages.microsoft.com";
    const source = "/ubuntu/26.04/prod";
    const index = `${source}/dists/resolute/InRelease`;

    // The temporary certificate is trusted by this isolated APT invocation only, never by the host or browser.
    await run("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${host}`,
        "-addext",
        `subjectAltName=DNS:${host}`,
        "-keyout",
        "key.pem",
        "-out",
        "cert.pem",
    ], { cwd: dir });
    fs.chmodSync(dir, 0o755);
    const requests = [];
    const endpoint = https.createServer({
        key: fs.readFileSync(path.join(dir, "key.pem")),
        cert: fs.readFileSync(path.join(dir, "cert.pem")),
    }, (req, res) => {
        requests.push([req.method, req.headers.host, req.url]);
        res.writeHead(403, { Connection: "close" });
        res.end("Forbidden");
    });
    const proxy = http.createServer();
    proxy.on("connect", (req, socket, head) => {
        if (req.url !== `${host}:443` || head.length) return socket.destroy();
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        endpoint.emit("connection", socket);
    });
    await new Promise((resolve, reject) => proxy.on("error", reject).listen(0, "127.0.0.1", resolve));
    t.after(() => proxy.close());

    for (const sub of ["lists/partial", "cache", "log"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.writeFileSync(path.join(dir, "sources.list"), `deb https://${host}${source} resolute main\n`);
    env.APT_CONFIG = path.join(dir, "apt.conf");
    fs.writeFileSync(env.APT_CONFIG, `
        Dir::Etc::parts "-";
        Dir::Etc::main "-";
        Dir::Etc::sourcelist "${dir}/sources.list";
        Dir::Etc::sourceparts "-";
        Dir::State::lists "${dir}/lists";
        Dir::Cache "${dir}/cache";
        Dir::Log "${dir}/log";
        Acquire::Retries "0";
        Acquire::https::CaInfo "${dir}/cert.pem";
        Acquire::https::Proxy "http://127.0.0.1:${proxy.address().port}";
    `);
    await assert.rejects(run("apt-get", ["update"], { env, timeout: 20_000 }), error => {
        assert.equal(error.code, 100, error.stderr);
        assert.match(error.stderr, /403\s+Forbidden/);
        return true;
    });
    assert.deepEqual(requests, [["GET", host, index]]);
    const result = await run(process.execPath, [entry], { env, timeout: 90_000 });
    assert.match(result.stdout, /Verified Compose Chromium/);
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, "utf8"), `chromium=${chromium.executablePath()}\n`);
    assert.equal(requests.length, 1, "browser preparation must not refresh APT");
    t.diagnostic(`GET https://${host}${index} -> 403 (apt-get exit 100); ${result.stdout.trim()}`);
});

for (const fault of ["missing", "unlaunchable"]) {
    test(`Compose setup refuses ${fault} Chromium before handing off to the suite`, async t => {
        const env = fixture(t);
        const cache = path.dirname(env.GITHUB_OUTPUT);
        env.PLAYWRIGHT_BROWSERS_PATH = cache;
        // Model a partial installation: a cache marker must not count as browser readiness.
        for (const build of browsers.filter(browser => ["chromium", "ffmpeg"].includes(browser.name))) {
            const dir = path.join(cache, `${build.name}-${build.revision}`);
            fs.mkdirSync(dir);
            fs.writeFileSync(path.join(dir, "INSTALLATION_COMPLETE"), "");
        }
        if (fault === "unlaunchable") {
            const relative = path.relative(process.env.PLAYWRIGHT_BROWSERS_PATH, chromium.executablePath());
            assert.match(relative, /^chromium-\d+\//);
            const binary = path.join(cache, relative);
            fs.mkdirSync(path.dirname(binary), { recursive: true });
            fs.writeFileSync(binary, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
        }
        await assert.rejects(run(process.execPath, [entry], { env, timeout: 60_000 }), error => {
            assert.equal(error.code, 1, error.stderr);
            assert.match(error.stderr, /Compose Chromium setup failed before the recovery suite/);
            assert.match(error.stderr, fault === "missing" ? /missing or unexpected locked Chromium/ : /exitCode=42/);
            return true;
        });
        assert.equal(fs.existsSync(env.GITHUB_OUTPUT), false);
        assert.equal(fs.existsSync(env.COMPOSE_CI_PROGRESS), false);
    });
}
