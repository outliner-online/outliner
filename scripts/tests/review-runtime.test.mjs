import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const runtime = join(root, "scripts/review-runtime.mjs");

function invoke({ command, args, cwd, env }) {
    return run(command, args, {
        cwd,
        env: { ...process.env, ...env },
        timeout: 240000,
        maxBuffer: 16 * 1024 * 1024,
    });
}

const prepare = (env) => invoke({ command: process.execPath, args: [runtime, "prepare"], cwd: root, env });
const directories = async () => (await readdir(root)).filter(name => name.startsWith(".review-runtime-")).sort();

async function firestore(runtime, marker, write) {
    const { endpoints, project } = runtime;
    const url =
        `http://${endpoints.firestore}/v1/projects/${project}/databases/(default)/documents/reviewRuntime/${marker}`;
    const headers = { Authorization: "Bearer owner", "Content-Type": "application/json" };
    return fetch(url, {
        headers,
        ...(write && { method: "PATCH", body: JSON.stringify({ fields: { marker: { stringValue: marker } } }) }),
        signal: AbortSignal.timeout(5000),
    });
}

async function runTests(runtime) {
    await invoke(runtime.server);
    const server = JSON.parse(await readFile(runtime.server.report, "utf8"));
    assert.equal(server.stats.tests, 1);
    assert.equal(server.stats.passes, 1);
    assert.equal(server.stats.pending, 0);
    assert.equal(server.passes[0].title,
        "preserves attribution and revokes authority across processes, transitions and UID reuse");

    await invoke(runtime.undo);
    const browser = JSON.parse(await readFile(runtime.undo.report, "utf8"));
    assert.deepEqual(
        [browser.stats.expected, browser.stats.unexpected, browser.stats.skipped, browser.stats.flaky],
        [1, 0, 0, 0],
    );
    const spec = browser.suites[0].suites[0].specs[0];
    assert.equal(spec.title, "undo reverses the last edit, and both buttons track the history");
    assert.equal(spec.tests[0].results[0].status, "passed");
}

test(
    "Review runtime executes Firebase and browser Undo tests in two isolated runtimes and cleans up only its own resources",
    {
        timeout: 900000,
    },
    async () => {
        const active = new Set();
        const originalDirectories = await directories();
        async function start() {
            const { stdout } = await prepare();
            const contract = JSON.parse(stdout);
            active.add(contract);
            assert.equal(contract.version, 1);
            assert.equal(contract.status, "ready");
            return contract;
        }

        try {
            const results = await Promise.allSettled([start(), start()]);
            const failed = results.find(result => result.status === "rejected");
            if (failed) throw failed.reason;
            const [a, b] = results.map(result => result.value);
            assert.notEqual(a.project, b.project);
            const endpoints = [...Object.values(a.endpoints), ...Object.values(b.endpoints)];
            assert.equal(new Set(endpoints).size, endpoints.length);

            const [markerA, markerB] = [randomUUID(), randomUUID()];
            assert.equal((await firestore(a, markerA, true)).status, 200);
            assert.equal((await firestore(b, markerB, true)).status, 200);
            assert.equal((await firestore(a, markerB)).status, 404);
            assert.equal((await firestore(b, markerA)).status, 404);

            await runTests(a);
            await runTests(b);
            await invoke(a.release);
            active.delete(a);
            await assert.rejects(fetch(`http://${a.endpoints.client}/`, { signal: AbortSignal.timeout(5000) }));

            const beforeFailure = await directories();
            await assert.rejects(prepare({ PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: join(root, "missing-chromium") }),
                error => {
                    assert.equal(error.code, 1);
                    assert.equal(error.stdout, "");
                    assert.match(error.stderr, /browser-check exited during setup/);
                    return true;
                });
            assert.deepEqual(await directories(), beforeFailure);

            const surviving = await firestore(b, markerB);
            assert.equal(surviving.status, 200);
            assert.equal((await surviving.json()).fields.marker.stringValue, markerB);
            assert.equal((await fetch(`http://${b.endpoints.client}/`, { signal: AbortSignal.timeout(5000) })).status,
                200);
        } finally {
            await Promise.all([...active].map(contract => invoke(contract.release)));
            assert.deepEqual(await directories(), originalDirectories);
        }
    },
);
