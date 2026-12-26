import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readdirSync,
    readSync,
    realpathSync,
    rmdirSync,
    rmSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { getSystemErrorMap } from "node:util";

// The launcher owns admission and the lifetime of the leaf. Never infer a
// partition from TMPDIR, or fall back to unpartitioned allocation on bad input.
export function reviewScratch(env) {
    const {
        AUTO_CODER_REVIEW_SCRATCH: path,
        AUTO_CODER_REVIEW_SLOT: slot,
        AUTO_CODER_REVIEW_SLOT_COUNT: slots,
    } = env;
    if (path === undefined && slot === undefined && slots === undefined) return undefined;
    if (
        !path || !isAbsolute(path) || Buffer.byteLength(path) > 48 || slots !== "16"
        || !/^(?:[0-9]|1[0-5])$/.test(slot)
    ) {
        throw new Error("Invalid review scratch assignment");
    }
    const info = lstatSync(path);
    if (
        !info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o7777) !== 0o700
        || realpathSync.native(path) !== path
    ) {
        throw new Error("Expected a canonical private review scratch directory");
    }
    return { path, slot: Number(slot), slots: Number(slots) };
}

export function pinDirectory(path) {
    return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

export function assertRuntimeDirectory(dir, fd) {
    const original = fstatSync(fd, { bigint: true });
    const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
        throw new Error(`Review runtime workspace was moved or replaced: ${dir}`);
    }
}

export function removeRuntimeDirectory(dir, fd) {
    assertRuntimeDirectory(dir, fd);
    // Traverse only the directory pinned at prepare time, even if the
    // checkout entry changes while cleanup is in progress.
    const owned = `/proc/self/fd/${fd}`;
    for (const entry of readdirSync(owned)) {
        rmSync(join(owned, entry), { recursive: true, force: true });
    }
    assertRuntimeDirectory(dir, fd);
    // Only remove the now-empty entry. Never recurse through the checkout path.
    rmdirSync(dir);
}

// firebase-tools 15.22.1 logs the original stack immediately before its generic
// exit-2 message. Read only the pinned workspace's regular file before cleanup.
// Never send raw debug lines (which can contain credentials) to the caller.
export function firebaseCrashSummary(workspaceFd, ports) {
    try {
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        const fd = openSync(`/proc/self/fd/${workspaceFd}/firebase-debug.log`, flags);
        let tail;
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid()) return "debug log unavailable";
            const buffer = Buffer.alloc(Math.min(stat.size, 65536));
            const length = readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length);
            tail = buffer.toString("utf8", 0, length);
        } finally {
            closeSync(fd);
        }

        const end = tail.lastIndexOf("[error] Error: An unexpected error has occurred.");
        if (end < 0) return "no generic CLI exception recorded";
        const start = tail.lastIndexOf("[debug] [", end);
        if (start < 0) return "no exception in debug tail";
        const stack = tail.slice(start, end).split("\n");
        const header = stack[0].replace(/^\[debug\] \[[\dTZ:.+-]+\] /, "");
        const type = header.match(/^(Error|TypeError|RangeError|SyntaxError|ReferenceError|AggregateError)\b/)?.[1];
        if (!type) return "unrecognized CLI exception";
        const before = tail.slice(0, start);
        const milestone = before.includes("functions: Watching")
            ? "functions-watch"
            : before.includes("Local server: http://127.0.0.1:")
            ? "hosting-started"
            : "unknown";
        const details = [`milestone=${milestone}`, type];
        const cause = header.match(/^Error: (?:(listen|connect|bind|spawn|open|watch) )?(E[A-Z0-9_]+)\b/);
        if (cause && [...getSystemErrorMap().values()].some(([code]) => code === cause[2])) {
            details.push(...cause.slice(1).filter(Boolean));
        }
        if (header.includes("Cannot find module")) details.push("module missing");
        const port = header.match(/127\.0\.0\.1:(\d{1,5})\b/)?.[1];
        if (port) {
            const service = Object.keys(ports).find(name => ports[name] === Number(port));
            details.push(`loopback=${port}`, `assigned=${service ?? "none"}`);
        } else if (/\/fire_emu_[0-9a-f]{16}\.sock\b/.test(header)) {
            details.push("Functions IPC");
        }
        for (const line of stack.slice(1, 11)) {
            if (!line.startsWith("    at ")) break;
            const frame = line.match(
                /((?:node:(?:net|fs|events|child_process)|(?:controller|loggingEmulator|functionsEmulator|hostingEmulator|portUtils|websocket-server|registry)\.js):\d{1,6}:\d{1,5})\)?$/,
            );
            if (frame) details.push(frame[1]);
            if (details.length >= 8) break;
        }
        return details.join(" ");
    } catch {
        return "debug log unavailable";
    }
}
