import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import {
    acquirePortLease,
    bindPortProbe,
    portReservation,
    requirePortClosed,
    reviewPort,
} from "../review-runtime-ports.mjs";
import { reviewTestTemp } from "./fixtures/review-runtime.mjs";

async function testLeaseDirectory(t) {
    const directory = await reviewTestTemp("outliner-port-lease-test-");
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

const allocator = new URL("../review-runtime-ports.mjs", import.meta.url).href;
const host = "127.0.0.1";

test("each of 16 partitions stays disjoint and respects live handoff claims in its own leaf", async t => {
    const path = await testLeaseDirectory(t);
    for (let slot = 0; slot < 16; slot++) {
        const scratch = { path, slot, slots: 16 };
        const port = reviewPort(scratch);
        assert.ok(port >= 49152 && port <= 65535);
        assert.equal(port % 16, slot);
        const release = acquirePortLease(path, port);
        try {
            const peer = portReservation({ scratch, choosePort: () => port });
            await assert.rejects(peer.allocate(["client"], host, AbortSignal.timeout(1000)), /in 32 attempts/);
            assert.deepEqual(await readdir(path), [String(port)]);
        } finally {
            release();
        }
    }
    assert.deepEqual(await readdir(path), []);
});

test("release fails and leaves an unrelated replacement lease alone", async t => {
    const path = await testLeaseDirectory(t);
    const release = acquirePortLease(path, 49152);
    await rename(join(path, "49152"), join(path, "moved"));
    await mkdir(join(path, "49152"));
    assert.throws(release, /moved or replaced/);
    assert.deepEqual((await readdir(path)).sort(), ["49152", "moved"]);
});

async function competingClaim(directory, port) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
        import { acquirePortLease } from ${JSON.stringify(allocator)};
        const release = acquirePortLease(process.argv[1], Number(process.argv[2]));
        if (release) release();
        else process.exitCode = 2;
    `, directory, String(port)], { stdio: "inherit", signal: AbortSignal.timeout(5000) });
    const [code, signal] = await once(child, "exit");
    assert.equal(signal, null);
    assert.ok(code === 0 || code === 2, `Competing allocator exited ${code}`);
    return code === 0;
}

test("a port lease excludes a competing process until the lease is released", async t => {
    const directory = await testLeaseDirectory(t);
    const release = acquirePortLease(directory, 39077);
    assert.ok(release);
    try {
        assert.equal(await competingClaim(directory, 39077), false);
        assert.equal(await competingClaim(directory, 39078), true);
    } finally {
        release();
    }
    assert.equal(await competingClaim(directory, 39077), true);
});

test("a competing allocator skips a leased port before binding during handoff", { timeout: 15000 }, async t => {
    const directory = await testLeaseDirectory(t);
    const owner = portReservation({ directory });
    const service = createServer();
    const signal = AbortSignal.timeout(5000);
    let contender;
    try {
        const { client: port } = await owner.allocate(["client"], host, signal);
        await owner.closeProbes();

        const candidates = [];
        const binds = [];
        contender = portReservation({
            directory,
            choosePort() {
                const candidate = candidates.length ? randomInt(49152, 65536) : port;
                candidates.push(candidate);
                return candidate;
            },
            probe(candidate, ...args) {
                binds.push(candidate);
                return bindPortProbe(candidate, ...args);
            },
        });
        const { client: other } = await contender.allocate(["client"], host, signal);
        assert.equal(candidates[0], port);
        assert.notEqual(other, port);
        assert.ok(binds.includes(other));
        assert.ok(!binds.includes(port), "contender tried to bind the owner's port");

        service.listen(port, host);
        await once(service, "listening");
        assert.equal(service.address().port, port);
        await assert.rejects(requirePortClosed(port, host), /still in use/);
        assert.ok(service.listening);
        assert.equal(await competingClaim(directory, port), false);
        await new Promise(resolve => service.close(resolve));
        await requirePortClosed(port, host);
        owner.releaseLeases();
        assert.equal(await competingClaim(directory, port), true);
    } finally {
        await new Promise(resolve => service.close(resolve));
        await contender?.closeProbes();
        contender?.releaseLeases();
        await owner.closeProbes();
        owner.releaseLeases();
    }
});

test("a failed probe releases only its candidate lease before trying another port", { timeout: 15000 }, async t => {
    const external = createServer();
    const directory = await testLeaseDirectory(t);
    const signal = AbortSignal.timeout(5000);
    try {
        external.listen(0, host);
        await once(external, "listening");
        const { port } = external.address();
        const candidates = [];
        // This listener models a process outside the review allocator.
        const retrying = portReservation({
            directory,
            choosePort() {
                const candidate = candidates.length ? randomInt(49152, 65536) : port;
                candidates.push(candidate);
                return candidate;
            },
        });
        try {
            const { client: other } = await retrying.allocate(["client"], host, signal);
            assert.equal(candidates[0], port);
            assert.notEqual(other, port);
            assert.equal(external.listening, true);
            assert.equal(await competingClaim(directory, port), true);
        } finally {
            await retrying.closeProbes();
            retrying.releaseLeases();
        }
    } finally {
        await new Promise(resolve => external.close(resolve));
    }
});
