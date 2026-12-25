import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const source = "abc12345".repeat(5);
const secret = "PRIVATE_SENTINEL_6191";

test("Windows entry requires the five WSL endpoints before served and container identity", () => {
    const entry = readFileSync(join(root, "windows/start-backend.ps1"), "utf8");
    const endpoints = ["7090/", "7093/health", "57070/api/health", "59099/", "58080/"];
    const urls = entry.split("\n").find(line => line.startsWith("$urls = ")).match(/http:\/\/127\.0\.0\.1:[^']+/g);
    assert.deepEqual(urls, endpoints.map(s => "http://127.0.0.1:" + s));
    assert.match(
        entry,
        /\$ErrorActionPreference = 'Stop'[\s\S]*verify-services\.sh[\s\S]*if \(\$LASTEXITCODE -ne 0\) \{ throw 'Linux services/,
    );
    const steps = [
        "Linux services failed",
        '. "$PSScriptRoot/localhost-readiness.ps1"',
        'Wait-LocalhostReadiness -Urls $urls -Source $sha -EvidencePath "$output/windows-localhost-readiness.json" -DeadlineSeconds 300',
        "verify-served-revision.mjs",
        "if ($label -ne $sha)",
    ];
    let previous = -1;
    for (const step of steps) {
        assert.ok(entry.indexOf(step) > previous, step);
        previous = entry.indexOf(step);
    }
});

async function exercise(t, mode, seconds, ready) {
    const dir = mkdtempSync(join(root, "readiness-"));
    const output = join(dir, "windows-localhost-readiness.json");
    const fifthRequests = [];
    const hits = [0, 0, 0, 0, 0];
    const holdNextSweep = mode === "empty" || mode === "truncated" || mode === "reset";
    const probeTargets = new Set();
    const firstSweep = new Set();
    let heldFirst = false;
    const server = createServer((req, res) => {
        const [path, phase] = req.url.split("?");
        const id = Number(path.slice(1));
        const round = phase === "probe" ? 0 : ++hits[id];
        res.setHeader("X-Private", secret);
        if (phase === "probe") {
            probeTargets.add(id);
        } else if (holdNextSweep) {
            // HttpWebRequest can retry a reset on a fresh connection. Keep
            // resetting those retries until the gate starts its next sweep.
            if (firstSweep.size === urls.length && id === 0) heldFirst = true;
            if (heldFirst) return res.write(secret); // Withhold EOF through the deadline.
            firstSweep.add(id);
        }
        if (mode === "alternate" && id === 3 + round % 2) res.statusCode = 503;
        if (id === 4) {
            fifthRequests.push(performance.now());
            if (mode === "retry" && round === 1) res.statusCode = 503;
            if (mode === "redirect") res.writeHead(302, { Location: "/0" });
            if (mode === "error") res.writeHead(503, secret);
            if (mode === "empty") res.statusCode = 204;
            if (mode === "reset") return req.socket.resetAndDestroy();
            if (mode === "hang") return;
            if (mode === "late") {
                const timer = setTimeout(() => res.end(secret), 1800);
                res.once("close", () => clearTimeout(timer));
                return;
            }
            if (mode === "stall") return res.write(secret);
            if (mode === "truncated") res.writeHead(200, { "Content-Length": 1000, Connection: "close" });
        }
        res.end(secret);
    });
    t.after(() => {
        server.closeAllConnections();
        server.close();
        rmSync(dir, { recursive: true });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const urls = hits.map((_, i) => `http://127.0.0.1:${server.address().port}/${i}`);
    const command = [
        "$ErrorActionPreference = 'Stop'",
        '. "$env:HELPER"',
        // Check body handling with a fresh request budget per URL, independently
        // of the last-sweep evidence emitted by Wait-LocalhostReadiness.
        ...(holdNextSweep
            ? [
                '$samples = foreach ($url in ($env:TARGETS -split ",")) { Test-LocalhostService ($url + "?probe") ([Diagnostics.Stopwatch]::StartNew()) 3000 }',
                'ConvertTo-Json -InputObject $samples | Set-Content -LiteralPath "$env:EVIDENCE.probes"',
            ]
            : []),
        'Wait-LocalhostReadiness -Urls ($env:TARGETS -split ",") -Source $env:REVISION -EvidencePath $env:EVIDENCE'
        + " -DeadlineSeconds " + seconds,
        "Write-Output 'identity-gate-reached'",
    ].join("; ");
    const shell = process.platform === "win32" ? "powershell.exe" : "pwsh";
    const child = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", command], {
        env: {
            ...process.env,
            HELPER: join(root, "windows/localhost-readiness.ps1"),
            TARGETS: urls.join(","),
            REVISION: source,
            EVIDENCE: output,
        },
        timeout: 15000,
    });
    let log = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => log += data);
    const [code] = await once(child, "close");
    if (mode === "hang" || mode === "stall") {
        const interval = fifthRequests[1] - fifthRequests[0];
        // Includes the 250 ms retry pause and the four other local requests.
        assert.ok(interval >= 3000 && interval < 4000, String(interval));
    }
    const raw = readFileSync(output, "utf8").replace(/^\uFEFF/, "");
    assert.equal((log + raw).includes(secret), false);
    assert.equal(code, ready ? 0 : 1, log);
    assert.equal(log.includes("identity-gate-reached"), ready);
    if (!ready) assert.match(log, /Windows localhost did not reach every Linux Compose service/);
    const evidence = JSON.parse(raw);
    assert.equal(evidence.source, source);
    assert.equal(evidence.deadlineSeconds, seconds);
    assert.equal(evidence.ready, ready);
    assert.deepEqual(Object.keys(evidence.services).sort(), urls);
    assert.deepEqual(Object.keys(evidence.diagnostics).sort(), urls);
    assert.ok(hits.every(n => n > 0));
    const samples = urls.map(url => evidence.diagnostics[url]);
    assert.deepEqual(urls.map(url => evidence.services[url]), samples.map(s => s.result === "ok"));
    if (holdNextSweep) {
        const probes = readFileSync(output + ".probes", "utf8").replace(/^\uFEFF/, "");
        assert.equal(probes.includes(secret), false);
        assert.deepEqual([...probeTargets], [0, 1, 2, 3, 4]);
        assert.deepEqual([...firstSweep], [0, 1, 2, 3, 4]);
        assert.ok(heldFirst, "expected a held request after the full sweep");
        assertIncompleteSweep(samples);
        return { hits, samples, probes: JSON.parse(probes) };
    }
    for (const sample of samples.slice(0, mode === "alternate" ? 3 : 4)) {
        assert.deepEqual(sample, { result: "ok", statusCode: 200 });
    }
    return { hits, samples };
}

for (const mode of ["healthy", "retry", "redirect"]) {
    test("all five ready: " + mode, async t => {
        const { hits, samples } = await exercise(t, mode, 5, true);
        assert.deepEqual(samples[4], { result: "ok", statusCode: 200 });
        if (mode === "retry") assert.deepEqual(hits, [2, 2, 2, 2, 2]);
        if (mode === "redirect") assert.equal(hits[0], 2);
    });
}

for (const [mode, expected, seconds = 2] of [
    ["error", { result: "non-200", statusCode: 503 }],
    ["hang", { result: "timeout" }, 5],
    ["stall", { result: "timeout" }, 5],
    ["late", { result: "timeout" }, 1],
]) {
    test("four of five must fail: " + mode, async t => {
        const { hits, samples } = await exercise(t, mode, seconds, false);
        assert.deepEqual(samples[4], expected);
        if (mode !== "late") assert.ok(hits[4] >= 2);
    });
}

function assertIncompleteSweep(samples) {
    assert.ok(samples.some(sample => sample.result === "timeout"), "expected a held probe to expire");
    for (const sample of samples) {
        assert.ok(["timeout", "deadline"].includes(sample.result), "unexpected sample in held sweep");
    }
}

test("held sweep allows different numbers of expired probes", () => {
    for (const count of [1, 2]) {
        assertIncompleteSweep(Array.from({ length: 5 }, (_, i) => ({ result: i < count ? "timeout" : "deadline" })));
    }
});

test("held sweep rejects a prior reset mixed with deadline results", () => {
    const mixed = [{ result: "timeout" }, ...Array(3).fill({ result: "deadline" }), { result: "transport" }];
    assert.throws(() => assertIncompleteSweep(mixed), /unexpected sample in held sweep/);
});

test("held sweep rejects stale successes from the first four services", () => {
    const stale = [...Array(4).fill({ result: "ok", statusCode: 200 }), { result: "timeout" }];
    assert.throws(() => assertIncompleteSweep(stale), /unexpected sample in held sweep/);
});

for (const [mode, expected] of [
    ["empty", { result: "non-200", statusCode: 204 }],
    ["reset", { result: "transport" }],
    ["truncated", { result: "transport" }],
]) {
    test("four of five must fail: " + mode, async t => {
        // Allow a full 3s probe plus retry progress. Only the independent
        // probes can establish fixture health and classify the original fault.
        const { probes } = await exercise(t, mode, 5, false);
        assert.deepEqual(probes, [
            ...Array(4).fill({ result: "ok", statusCode: 200 }),
            expected,
        ]);
    });
}

test("alternating failures never accumulate into readiness", async t => {
    const { hits, samples } = await exercise(t, "alternate", 2, false);
    assert.ok(hits.every(n => n >= 2 && n === hits[0]));
    assert.deepEqual(samples[3 + hits[0] % 2], { result: "non-200", statusCode: 503 });
    assert.deepEqual(samples[4 - hits[0] % 2], { result: "ok", statusCode: 200 });
});
