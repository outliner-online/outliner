import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { basename, join } from "node:path";

const dependencyDirectories = ["client", "server", "functions", "shared"];

export async function deepCheckout(root, t) {
    const temporary = await mkdtemp("/tmp/outliner-review-contract-");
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

export async function firebaseIpc(runtime) {
    const response = await fetch(`http://${runtime.endpoints.hub}/`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const { pid } = await response.json();
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    const env = (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
    const tmp = env.find(entry => entry.startsWith("TMPDIR="))?.slice("TMPDIR=".length);
    assert.ok(tmp && tmp.startsWith("/tmp/outliner-review-ipc-"));
    const info = await stat(tmp);
    assert.ok(info.isDirectory());
    assert.equal(info.uid, process.getuid());
    assert.equal(info.mode & 0o777, 0o700);
    assert.ok(Buffer.byteLength(join(tmp, "fire_emu_0123456789abcdef.sock")) <= 107);
    return tmp;
}
