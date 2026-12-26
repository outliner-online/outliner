import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { aliasRuntimePath, browserPreparationBarrier, deepCheckout, firebaseIpc } from "./fixtures/review-runtime.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
function invoke({ command, args, cwd, env }) {
    return run(command, args, {
        cwd,
        env: { ...process.env, ...env },
        timeout: 240000,
        maxBuffer: 16 * 1024 * 1024,
    });
}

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

async function assertMarker(runtime, marker) {
    const response = await firestore(runtime, marker);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).fields.marker.stringValue, marker);
}

async function runTests(runtime) {
    await rm(runtime.server.report, { force: true });
    await invoke(runtime.server);
    const server = JSON.parse(await readFile(runtime.server.report, "utf8"));
    assert.equal(server.stats.tests, 1);
    assert.equal(server.stats.passes, 1);
    assert.equal(server.stats.pending, 0);
    assert.equal(server.passes[0].title,
        "preserves attribution and revokes authority across processes, transitions and UID reuse");

    await rm(runtime.undo.report, { force: true });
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
    async t => {
        const checkout = await deepCheckout(root, t);
        const prepare = env => invoke({
            command: process.execPath,
            args: [join(checkout, "scripts/review-runtime.mjs"), "prepare"],
            cwd: checkout,
            env,
        });
        const directories = async () =>
            (await readdir(checkout))
                .filter(name => name.startsWith(".review-runtime-")).sort();
        const active = new Set();
        const originalDirectories = await directories();
        async function start(env) {
            const { stdout } = await prepare(env);
            const contract = JSON.parse(stdout);
            active.add(contract);
            assert.equal(contract.version, 1);
            assert.equal(contract.status, "ready");
            return contract;
        }

        const barrier = await browserPreparationBarrier(t);
        const waiting = new AbortController();
        const healthy = [start(), start()];
        const failed = assert.rejects(start({
            PATH: barrier.path,
            PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: join(checkout, "missing-chromium"),
        }), error => {
            assert.equal(error.code, 1);
            assert.equal(error.stdout, "");
            assert.match(error.stderr, /browser-check exited during setup/);
            return true;
        });
        try {
            const [a, b] = await Promise.race([
                Promise.all([...healthy, barrier.reached(AbortSignal.any([waiting.signal, t.signal]))]),
                failed.then(() => assert.fail("Failing preparation completed before the barrier was released")),
            ]);
            assert.equal((await directories()).length, originalDirectories.length + 3);
            assert.notEqual(a.project, b.project);
            const [ipcA, ipcB] = await Promise.all([firebaseIpc(a), firebaseIpc(b)]);
            assert.notEqual(ipcA, ipcB);
            const endpoints = [...Object.values(a.endpoints), ...Object.values(b.endpoints)];
            assert.equal(new Set(endpoints).size, endpoints.length);

            const [markerA, markerB] = [randomUUID(), randomUUID()];
            assert.equal((await firestore(a, markerA, true)).status, 200);
            assert.equal((await firestore(b, markerB, true)).status, 200);
            assert.equal((await firestore(a, markerB)).status, 404);
            assert.equal((await firestore(b, markerA)).status, 404);
            await assertMarker(b, markerB);

            await barrier.release();
            await failed;
            assert.deepEqual(await directories(), [basename(a.server.cwd), basename(b.server.cwd)].sort());
            await assertMarker(b, markerB);

            await runTests(a);
            await runTests(b);
            await aliasRuntimePath(a.server.cwd, b.server.cwd,
                () => assert.rejects(invoke(a.release), /release target does not match this supervisor/));
            await invoke(a.release);
            active.delete(a);
            await assert.rejects(stat(ipcA), { code: "ENOENT" });
            assert.ok((await stat(ipcB)).isDirectory());
            await assert.rejects(fetch(`http://${a.endpoints.client}/`, { signal: AbortSignal.timeout(5000) }));

            assert.deepEqual(await directories(), [basename(b.server.cwd)]);
            await assertMarker(b, markerB);
            assert.equal((await fetch(`http://${b.endpoints.client}/`, { signal: AbortSignal.timeout(5000) })).status,
                200);
            await runTests(b);
            await invoke(b.release);
            active.delete(b);
            await assert.rejects(stat(ipcB), { code: "ENOENT" });
        } finally {
            waiting.abort();
            try {
                await barrier.release();
            } finally {
                await Promise.allSettled([...healthy, failed]);
                await Promise.all([...active].map(contract => invoke(contract.release)));
                assert.deepEqual(await directories(), originalDirectories);
            }
        }
    },
);
