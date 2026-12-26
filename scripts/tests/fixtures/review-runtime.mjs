import assert from "node:assert/strict";
import { existsSync, watch } from "node:fs";
import { cp, mkdir, mkdtemp, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const dependencyDirectories = ["client", "server", "functions", "shared"];

export function reviewTestTemp(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}

export async function deepCheckout(root, t) {
    const temporary = await reviewTestTemp("outliner-review-contract-");
    t.after(() => rm(temporary, { recursive: true, force: true }));
    const checkout = join(temporary, "nested-checkout-".repeat(9), "outliner");
    await mkdir(checkout, { recursive: true });
    for (const name of dependencyDirectories) {
        await cp(join(root, name), join(checkout, name), {
            recursive: true,
            filter: path =>
                ![
                    "node_modules",
                    "logs",
                    ".svelte-kit",
                    "coverage",
                    "test-results",
                    "playwright-report",
                    ".env",
                    ".env.local",
                    ".env.production",
                ].includes(basename(path)),
        });
    }
    await mkdir(join(checkout, "scripts/ci"), { recursive: true });
    for (const name of [
        "scripts/review-runtime.mjs",
        "scripts/review-runtime-directory.mjs",
        "scripts/review-runtime-release.mjs",
        "scripts/review-runtime-ports.mjs",
        "scripts/review-runtime-vite.mjs",
        "scripts/require-java-21.sh",
        "scripts/firebase-cli.sh",
        "scripts/run-server-test-command.sh",
        "scripts/ci/firefox-browser-home.cjs",
        "firebase.emulator.json",
        ".firebase-tools-version",
        "firestore.rules",
        "firestore.indexes.json",
        "storage.rules",
    ]) {
        await cp(join(root, name), join(checkout, name));
    }
    for (const name of dependencyDirectories) {
        const installed = join(root, name, "node_modules");
        if (
            await stat(installed).catch(error => {
                if (error.code !== "ENOENT") throw error;
            })
        ) await symlink(installed, join(checkout, name, "node_modules"), "dir");
    }
    const oldSocket = join(checkout, ".review-runtime-XXXXXX/tmp/fire_emu_0123456789abcdef.sock");
    assert.ok(Buffer.byteLength(oldSocket) > 107);
    return checkout;
}

export async function waitForFile(path, signal) {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers();
    const check = () => {
        if (existsSync(path)) resolve();
    };
    const abort = () => reject(signal.reason);
    const watcher = watch(dirname(path), check);
    watcher.on("error", reject);
    signal.addEventListener("abort", abort, { once: true });
    try {
        check();
        await promise;
    } finally {
        signal.removeEventListener("abort", abort);
        watcher.close();
    }
}

export async function browserPreparationBarrier(t) {
    const directory = await reviewTestTemp("outliner-review-barrier-");
    t.after(() => rm(directory, { recursive: true, force: true }));
    const reached = join(directory, "reached");
    const released = join(directory, "released");
    const shellQuote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
    const pause = `
        import { writeFile } from "node:fs/promises";
        import { waitForFile } from ${JSON.stringify(import.meta.url)};
        await writeFile(${JSON.stringify(reached)}, "");
        await waitForFile(${JSON.stringify(released)}, AbortSignal.timeout(120000));
    `;
    // Only the failing preparation sees this PATH. The real Firebase stack is
    // ready when it calls this command. Pause before the browser launch timeout
    // starts, then run normal client preparation and the missing-browser check.
    await writeFile(join(directory, "npm"), `#!/bin/bash
set -e
if [ "$#" -eq 2 ] && [ "$1" = run ] && [ "$2" = paraglide:compile ]; then
    ${shellQuote(process.execPath)} --input-type=module -e ${shellQuote(pause)}
fi
export PATH=${shellQuote(process.env.PATH)}
exec npm "$@"
`, { mode: 0o700 });
    return {
        path: `${directory}:${process.env.PATH}`,
        reached: signal => waitForFile(reached, signal),
        release: () => writeFile(released, ""),
    };
}

export async function aliasRuntimePath(original, replacement, check) {
    const moved = `${original}-moved`;
    await rename(original, moved);
    try {
        await symlink(replacement, original);
        try {
            await check();
        } finally {
            await unlink(original);
        }
    } finally {
        await rename(moved, original);
    }
}
