import assert from "node:assert/strict";
import { constants } from "node:fs";
import { open, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { firebaseCrashSummary } from "../review-runtime-directory.mjs";
import { reviewTestTemp } from "./fixtures/review-runtime.mjs";

// firebase-tools 15.22.1 logError emits the original stack before the generic message.
function crash(stack) {
    return `[debug] [2026-12-26T02:40:30.869Z] ${stack}\n[error] \n[error] Error: An unexpected error has occurred.\n`;
}

async function fixture(t) {
    const dir = await reviewTestTemp("outliner-firebase-diagnostic-");
    const fd = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    t.after(async () => {
        await fd.close();
        await rm(dir, { recursive: true, force: true });
    });
    return {
        log: join(dir, "firebase-debug.log"),
        summary: () => firebaseCrashSummary(fd.fd, { logging: 54001 }),
    };
}

test("Firebase exit diagnostics identify the failing assigned listener without printing log text", async t => {
    const { log, summary } = await fixture(t);
    await writeFile(log, [
        "x".repeat(70000),
        "[info] hosting: Local server: http://127.0.0.1:53023",
        crash("Error: listen EADDRINUSE: address already in use 127.0.0.1:54001\n"
            + "    at Server.setupListenHandle [as _listen2] (node:net:2390:16)\n"
            + "    at private (/secret/path/private.js:12:3)"),
        "[debug] Authorization: Bearer PRIVATE",
        "[info] functions: Watching /private/checkout",
    ].join("\n"));
    assert.equal(summary(),
        "milestone=hosting-started Error listen EADDRINUSE loopback=54001 assigned=logging node:net:2390:16");
});

test("Firebase exit diagnostics distinguish IPC and JS failures without exposing paths or messages", async t => {
    const { log, summary } = await fixture(t);
    await writeFile(log, crash("Error: listen EINVAL: invalid argument /private/fire_emu_1234567890abcdef.sock"));
    assert.equal(summary(), "milestone=unknown Error listen EINVAL Functions IPC");
    await writeFile(log, crash("TypeError: PRIVATE\n    at start (/private/loggingEmulator.js:21:9)"));
    assert.equal(summary(), "milestone=unknown TypeError loggingEmulator.js:21:9");
});

test("Firebase exit diagnostics tolerate missing or truncated logs and refuse symlinks", async t => {
    const { log, summary } = await fixture(t);
    assert.equal(summary(), "debug log unavailable");
    await writeFile(log, crash("Error: listen EACCES") + "x".repeat(70000));
    assert.equal(summary(), "no generic CLI exception recorded");
    await rename(log, log + ".other");
    await symlink(log + ".other", log);
    assert.equal(summary(), "debug log unavailable");
});
