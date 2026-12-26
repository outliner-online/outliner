import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { reviewScratch } from "../review-runtime-directory.mjs";
import { reviewTestTemp } from "./fixtures/review-runtime.mjs";

const cleanupModule = new URL("../review-runtime-directory.mjs", import.meta.url).href;

test("only a completely absent assignment selects the original v1 provider", () => {
    assert.equal(reviewScratch({}), undefined);
    const grant = {
        AUTO_CODER_REVIEW_SCRATCH: "/",
        AUTO_CODER_REVIEW_SLOT: "0",
        AUTO_CODER_REVIEW_SLOT_COUNT: "16",
    };
    for (const name of Object.keys(grant)) {
        assert.throws(() => reviewScratch({ ...grant, [name]: undefined }), /Invalid review scratch/);
    }
    for (const slot of ["", "-1", "00", "16", "2.0", " 1"]) {
        assert.throws(() => reviewScratch({ ...grant, AUTO_CODER_REVIEW_SLOT: slot }), /Invalid review scratch/);
    }
    assert.throws(() => reviewScratch({ ...grant, AUTO_CODER_REVIEW_SLOT_COUNT: "8" }), /Invalid review scratch/);
    for (const path of ["", "relative", "/" + "é".repeat(24)]) {
        assert.throws(() => reviewScratch({ ...grant, AUTO_CODER_REVIEW_SCRATCH: path }), /Invalid review scratch/);
    }
    assert.throws(() => reviewScratch(grant), /canonical private/);
});

test("prepare fails without a receipt for a partial assignment", async t => {
    const entry = fileURLToPath(new URL("../review-runtime.mjs", import.meta.url));
    const dir = await reviewTestTemp("outliner-invalid-grant-");
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = await open(join(dir, "receipt"), "wx");
    const diagnostic = await open(join(dir, "diagnostic"), "wx");
    try {
        const child = spawn(process.execPath, [entry, "prepare"], {
            env: { AUTO_CODER_REVIEW_SLOT: "1" },
            stdio: ["ignore", output.fd, diagnostic.fd],
            signal: AbortSignal.timeout(5000),
        });
        assert.deepEqual(await once(child, "close"), [1, null]);
        assert.equal((await output.stat()).size, 0);
        assert.equal(await readFile(join(dir, "diagnostic"), "utf8"), "Invalid review scratch assignment\n");
    } finally {
        await output.close();
        await diagnostic.close();
    }
});

for (const target of ["workspace", "replaced workspace", "replaced Firebase IPC directory"]) {
    test(
        `descriptor-owned cleanup handles a ${target}`,
        async () => {
            const replace = target.startsWith("replaced");
            const parent = await reviewTestTemp("outliner-review-cleanup-test-");
            try {
                const dir = join(parent, target.endsWith("IPC directory") ? "firebase-ipc" : "runtime");
                const moved = join(parent, "moved");
                const diagnostic = join(parent, "diagnostic");
                await mkdir(dir);
                await writeFile(join(dir, "owned-marker"), "owned");
                const fd = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                try {
                    const child = spawn(process.execPath, ["--input-type=module", "-e", `
                        import { readFileSync, writeFileSync } from "node:fs";
                        import { removeRuntimeDirectory } from ${JSON.stringify(cleanupModule)};
                        process.stdin.resume();
                        for await (const chunk of process.stdin) {}
                        process.chdir("/proc/self/fd/3");
                        if (readFileSync("owned-marker", "utf8") !== "owned") process.exit(2);
                        try {
                            removeRuntimeDirectory(process.argv[1], 3);
                        } catch (error) {
                            writeFileSync(process.argv[2], error.message);
                            process.exitCode = 1;
                        }
                    `, dir, diagnostic], {
                        stdio: ["pipe", "ignore", "ignore", fd.fd],
                        signal: AbortSignal.timeout(5000),
                    });
                    const exited = once(child, "close");
                    try {
                        if (replace) {
                            await rename(dir, moved);
                            await mkdir(dir);
                            await writeFile(join(dir, "unrelated-marker"), "unrelated");
                        }
                    } finally {
                        child.stdin.end();
                        await exited;
                    }
                    if (replace) {
                        assert.deepEqual(await exited, [1, null]);
                        assert.match(await readFile(diagnostic, "utf8"),
                            /Review runtime workspace was moved or replaced/);
                        assert.equal(await readFile(join(dir, "unrelated-marker"), "utf8"), "unrelated");
                        assert.equal(await readFile(join(moved, "owned-marker"), "utf8"), "owned");
                    } else {
                        assert.deepEqual(await exited, [0, null]);
                        await assert.rejects(stat(dir), { code: "ENOENT" });
                    }
                } finally {
                    await fd.close();
                }
            } finally {
                await rm(parent, { recursive: true, force: true });
            }
        },
    );
}

test("review fixture writes within declared scratch when global tmp is unwritable", async t => {
    const scratch = await reviewTestTemp("outliner-review-scratch-probe-");
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const fixture = new URL("./fixtures/review-runtime.mjs", import.meta.url);
    const child = spawn(process.execPath, [
        "--permission",
        `--allow-fs-read=${fileURLToPath(fixture)}`,
        `--allow-fs-read=${scratch}`,
        `--allow-fs-write=${scratch}`,
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        import { mkdtemp, writeFile } from "node:fs/promises";
        import { dirname, join } from "node:path";
        import { reviewTestTemp } from ${JSON.stringify(fixture.href)};
        await assert.rejects(mkdtemp("/tmp/outliner-review-cleanup-test-"), { code: "ERR_ACCESS_DENIED" });
        const directory = await reviewTestTemp("outliner-review-cleanup-test-");
        assert.equal(dirname(directory), process.env.TMPDIR);
        await writeFile(join(directory, "probe"), "ok");
        `,
    ], { env: { ...process.env, TMPDIR: scratch }, stdio: "inherit", signal: AbortSignal.timeout(5000) });
    assert.deepEqual(await once(child, "exit"), [0, null]);
});
