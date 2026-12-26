import { randomInt } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const allocationAttempts = 32;

export function acquirePortLease(directory, port) {
    const path = join(directory, String(port));
    try {
        mkdirSync(path, { mode: 0o700 });
    } catch (error) {
        if (error.code === "EEXIST") return undefined;
        throw error;
    }
    return () => rmdirSync(path);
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

export function portReservation({ choosePort = () => randomInt(49152, 65536), probe = bindPortProbe } = {}) {
    const directory = workerLeaseDirectory();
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
                    if (!Number.isInteger(port) || port < 1 || port > 65535) {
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
            while (leases.length) {
                leases.at(-1)();
                leases.pop();
            }
        },
    };
}
