import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createReleaseServer, releaseSocket } from "../review-runtime-release.mjs";
import { reviewTestTemp } from "./fixtures/review-runtime.mjs";

const entry = fileURLToPath(new URL("../review-runtime.mjs", import.meta.url));

async function release(dir, fd) {
    const stdio = ["ignore", "ignore", "inherit"];
    if (fd !== undefined) stdio.push(fd);
    const child = spawn(process.execPath, [entry, "release", dir], {
        stdio,
        signal: AbortSignal.timeout(5000),
    });
    const [code, signal] = await once(child, "exit");
    assert.equal(signal, null);
    return code;
}

test("stale direct release rejects a replacement supervisor and the held fd still reaches the original", {
    timeout: 20000,
}, async t => {
    const root = await reviewTestTemp("outliner-release-test-");
    t.after(() => rm(root, { recursive: true, force: true }));
    const a = join(root, "a");
    const b = join(root, "b");
    const moved = join(root, "moved-a");
    const stopped = [];
    async function listen(dir, name) {
        await mkdir(dir);
        const fd = await open(dir);
        const server = createReleaseServer(dir, fd.fd, socket => {
            stopped.push(name);
            socket.end("released\n");
        });
        t.after(async () => {
            await new Promise(resolve => server.close(resolve));
            await fd.close();
        });
        // Keep the pathname passed to bind short even under a deep TMPDIR.
        server.listen(join(`/proc/self/fd/${fd.fd}`, releaseSocket));
        await once(server, "listening");
        return fd;
    }

    const fd = await listen(a, "a");
    await listen(b, "b");
    await rename(a, moved);
    await rename(b, a);
    try {
        assert.equal(await release(a), 1);
        assert.deepEqual(stopped, []);
        assert.equal(await release("/proc/self/fd/3", fd.fd), 0);
        assert.deepEqual(stopped, ["a"]);
    } finally {
        await rename(a, b);
        await rename(moved, a);
    }
    assert.equal(await release(b), 0);
    assert.deepEqual(stopped, ["a", "b"]);
});
