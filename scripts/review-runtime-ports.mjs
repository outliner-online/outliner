import { randomInt } from "node:crypto";
import { once } from "node:events";
import { closeSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { assertRuntimeDirectory, pinDirectory } from "./review-runtime-directory.mjs";

const allocationAttempts = 32;

export function acquirePortLease(directory, port) {
    const path = join(directory, String(port));
    try {
        mkdirSync(path, { mode: 0o700 });
    } catch (error) {
        if (error.code === "EEXIST") return undefined;
        throw error;
    }
    const fd = pinDirectory(path);
    return () => {
        try {
            assertRuntimeDirectory(path, fd);
            rmdirSync(path);
        } finally {
            closeSync(fd);
        }
    };
}

export function workerLeaseDirectory() {
    const uid = process.getuid();
    const directory = `/tmp/outliner-review-ports-${uid}`;
    try {
        mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
    }
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
        throw new Error(`Expected a private Outliner port lease directory at ${directory}`);
    }
    return directory;
}

const closeProbe = socket => new Promise(resolve => socket.close(resolve));

export async function bindPortProbe(port, host, signal) {
    signal.throwIfAborted();
    const socket = createServer();
    try {
        socket.listen(port, host);
        await once(socket, "listening", { signal });
        return socket;
    } catch (error) {
        await closeProbe(socket);
        throw error;
    }
}

// Firebase can spawn detached Java processes. An occupied port after shutdown
// blocks reuse, but never authorizes signaling the current listener.
export async function requirePortClosed(port, host) {
    const socket = createConnection({ port, host, signal: AbortSignal.timeout(2000) });
    try {
        await once(socket, "connect");
        throw new Error(`Review runtime port ${port} still in use; port leases retained`);
    } catch (error) {
        if (error.code !== "ECONNREFUSED") throw error;
    } finally {
        socket.destroy();
    }
}

// The worker assigns mutually exclusive slots. Within one slot all prepares
// still share the same atomic claims across the probe-to-service handoff.
export function reviewPort({ slot = 0, slots = 1 } = {}) {
    return 49152 + slot + slots * randomInt(16384 / slots);
}

export function portReservation({
    scratch,
    directory = scratch?.path ?? workerLeaseDirectory(),
    choosePort = () => reviewPort(scratch),
    probe = bindPortProbe,
} = {}) {
    const sockets = [];
    const leases = [];
    let closing;

    return {
        async allocate(names, host, signal) {
            const ports = {};
            for (const name of names) {
                for (let attempt = 0; attempt < allocationAttempts; attempt++) {
                    signal.throwIfAborted();
                    const port = choosePort();
                    if (
                        !Number.isInteger(port) || port < 1 || port > 65535
                        || (scratch && (port < 49152 || port % scratch.slots !== scratch.slot))
                    ) {
                        throw new Error(`Expected a concrete TCP port, got ${port}`);
                    }
                    // Claim the concrete candidate before opening any socket.
                    // A peer may be handing off this port with no listener yet.
                    const release = acquirePortLease(directory, port);
                    if (!release) continue;
                    try {
                        sockets.push(await probe(port, host, signal));
                    } catch (error) {
                        release();
                        if (error.code === "EADDRINUSE") continue;
                        throw error;
                    }
                    leases.push(release);
                    ports[name] = port;
                    signal.throwIfAborted();
                    break;
                }
                if (ports[name] === undefined) {
                    throw new Error(`Could not allocate a private port for ${name} in ${allocationAttempts} attempts`);
                }
            }
            return ports;
        },
        closeProbes() {
            return closing ??= Promise.all(sockets.map(closeProbe));
        },
        releaseLeases() {
            let failure;
            while (leases.length) {
                try {
                    leases.pop()();
                } catch (error) {
                    failure ??= error;
                }
            }
            if (failure) throw failure;
        },
    };
}
