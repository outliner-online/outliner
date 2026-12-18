import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyServedRevision } from "./verify-served-revision.mjs";

export const paths = [
    "client/src/components/GlobalTextArea.svelte",
    "client/src/lib/KeyEventHandler.ts",
    "client/src/lib/Cursor.ts",
    "client/src/lib/cursor/CursorTextUtils.ts",
    "client/src/components/EditorOverlay.svelte",
    "client/src/components/OutlinerItem.svelte",
    "client/src/lib/compositionTextareaLayout.ts",
    "client/src/stores/EditorOverlayStore.svelte.ts",
];
export const committedByPath = Object.fromEntries(paths.map(path => [path, `committed ${path}\n`]));

export async function runFixture(mode, maxAttempts = 3) {
    const checkout = mkdtempSync(join(tmpdir(), "served-revision-"));
    try {
        return await verifyFixture(checkout, mode, maxAttempts);
    } finally {
        rmSync(checkout, { recursive: true, force: true });
    }
}

async function verifyFixture(checkout, mode, maxAttempts) {
    const git = (...args) => execFileSync("git", ["-C", checkout, ...args]);
    git("init", "--quiet");
    for (const [path, committed] of Object.entries(committedByPath)) {
        mkdirSync(join(checkout, path, ".."), { recursive: true });
        writeFileSync(join(checkout, path), committed);
    }
    git("add", ".");
    git("-c", "user.name=Verifier", "-c", "user.email=verifier@example.invalid", "commit", "--quiet", "-m", "fixture");
    if (mode === "dirty") writeFileSync(join(checkout, paths[0]), "dirty");

    const output = join(checkout, "identity.json");
    const transportObservations = [];
    let dropConnection = mode === "before-http";

    const server = createServer((request, response) => {
        const path = paths.find(candidate => request.url === `/${candidate.slice("client/".length)}?raw`);
        const attempt = Number(request.headers["x-fixture-attempt"]);
        const observe = outcome => transportObservations.push({ path, attempt, outcome });
        const reset = mode === "reset"
            || (["reset-twice", "before-http"].includes(mode) && transportObservations.length < 2);
        if (!path || (mode === "missing" && path === paths.at(-1))) {
            observe("missing");
            response.writeHead(404);
            return response.end();
        }
        if (reset) {
            // Consume the entire GET before closing without a response.
            request.once("end", () => {
                observe("reset");
                request.socket.destroy();
            });
            request.resume();
            return;
        }
        if (mode === "hang") return observe("hang");
        if (mode === "hang-body") {
            observe("hang-body");
            response.writeHead(200);
            response.write("export default ");
            return;
        }
        observe("served");
        const committed = committedByPath[path];
        const wrongLayout = mode === "wrong-layout-helper" && path === "client/src/lib/compositionTextareaLayout.ts";
        response.end(`export default ${JSON.stringify(mode === "wrong" || wrongLayout ? "wrong" : committed)};\n`);
    });
    server.on("connection", socket => {
        if (dropConnection) {
            dropConnection = false;
            socket.destroy();
        }
    });
    // Tag only this loopback producer's requests. The verifier persists its
    // attempt before fetch, including attempts that never reach HTTP.
    const created = channel("undici:request:create");
    let base;
    function tag({ request }) {
        if (request.origin !== base) return;
        try {
            const current = JSON.parse(readFileSync(output, "utf8")).attempts.at(-1);
            if (current.url === base + request.path) request.addHeader("x-fixture-attempt", String(current.attempt));
        } catch {
            // Diagnostics subscribers must not throw. An untagged request fails the oracle.
        }
    }
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        base = `http://127.0.0.1:${server.address().port}`;
        created.subscribe(tag);
        const result = await verifyServedRevision(checkout, base, output, {
            requestTimeoutMs: 150,
            overallTimeoutMs: 5000,
            maxAttempts,
        });
        assert.ok(readFileSync(output, "utf8") === JSON.stringify(result, null, 2), "persisted identity differs");
        return { result, transportObservations };
    } finally {
        created.unsubscribe(tag);
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}
