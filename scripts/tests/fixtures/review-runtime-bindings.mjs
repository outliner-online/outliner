import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rmdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { reviewScratch } from "../../review-runtime-directory.mjs";

const run = promisify(execFile);

export function invoke({ command, args, cwd, env }, scratch) {
    return run(command, args, {
        cwd,
        env: { ...process.env, ...grantEnvironment(scratch), ...env },
        timeout: 240000,
        maxBuffer: 16 * 1024 * 1024,
    });
}

// Only the product-local regression can supply its own disposable pool. Under
// an actual grant every prepare must use that one leaf and partition.
export async function runtimeAssignments(t) {
    const granted = reviewScratch(process.env);
    const pool = process.env.OUTLINER_REVIEW_TEST_POOL;
    if (!pool) return [granted, granted, granted];
    assert.equal(granted, undefined);
    return Promise.all([0, 15, 7].map(async slot => {
        const path = await mkdtemp(join(pool, "run-"));
        t.after(() => rmdir(path)); // Residue must fail the test.
        return { path, slot, slots: 16 };
    }));
}

function grantEnvironment(scratch) {
    return scratch && {
        AUTO_CODER_REVIEW_SCRATCH: scratch.path,
        AUTO_CODER_REVIEW_SLOT: String(scratch.slot),
        AUTO_CODER_REVIEW_SLOT_COUNT: String(scratch.slots),
    };
}

export async function assertListeners({ endpoints, scratch }, running) {
    const ports = Object.values(endpoints).map(endpoint => {
        assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
        return Number(endpoint.split(":")[1]);
    });
    await assertPorts(ports, scratch, running);
}

// A failed prepare has no receipt. In its dedicated fixture leaf the twelve
// numeric claims are still present at the barrier, before the launch failure.
export async function failedPreparationCleanup(failing, survivor) {
    if (!failing || failing.path === survivor.path) return;
    const names = await readdir(failing.path);
    const ports = names.filter(name => /^\d+$/.test(name)).map(Number);
    assert.equal(ports.length, 12);
    assert.ok(names.some(name => name.startsWith("outliner-review-ipc-")));
    return async () => {
        assert.deepEqual(await readdir(failing.path), []);
        await assertPorts(ports, failing, false);
    };
}

async function assertPorts(ports, scratch, running) {
    assert.equal(ports.length, 12);
    await Promise.all(ports.map(async port => {
        assert.ok(port >= 49152 && port <= 65535);
        if (scratch) {
            assert.equal(port % 16, scratch.slot);
            const lease = join(scratch.path, String(port));
            if (running) assert.ok((await stat(lease)).isDirectory());
            else await assert.rejects(stat(lease), { code: "ENOENT" });
        }
        const socket = createConnection({ host: "127.0.0.1", port, signal: AbortSignal.timeout(5000) });
        try {
            if (running) await once(socket, "connect");
            else await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
        } finally {
            socket.destroy();
        }
    }));
}

export async function firebaseIpc(runtime) {
    const response = await fetch(`http://${runtime.endpoints.hub}/`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const { pid } = await response.json();
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    const env = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
    const tmp = env.find(entry => entry.startsWith("TMPDIR="))?.slice("TMPDIR=".length);
    assert.ok(tmp);
    assert.equal(dirname(tmp), runtime.scratch?.path ?? "/tmp");
    assert.match(basename(tmp), /^outliner-review-ipc-.{6}$/);
    const info = await stat(tmp);
    assert.ok(info.isDirectory());
    assert.equal(info.uid, process.getuid());
    assert.equal(info.mode & 0o777, 0o700);
    if (runtime.scratch) {
        const manifest = JSON.parse(await readFile(join(tmp, "functions.yaml"), "utf8"));
        assert.ok(manifest.endpoints.health.httpsTrigger);
    }
    const health = await fetch(`http://${runtime.endpoints.hosting}/api/health`, { signal: AbortSignal.timeout(5000) });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, "OK");
    const sockets = (await readdir(tmp, { withFileTypes: true })).filter(file =>
        file.isSocket() && /^fire_emu_[0-9a-f]{16}\.sock$/.test(file.name)
    );
    assert.ok(sockets.length > 0, "Expected a real Firebase Functions worker socket");
    for (const socket of sockets) assert.ok(Buffer.byteLength(join(tmp, socket.name)) <= 107);
    return tmp;
}
