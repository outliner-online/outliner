import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const cleanupModule = new URL("../review-runtime-directory.mjs", import.meta.url).href;

for (const target of ["workspace", "replaced workspace", "replaced Firebase IPC directory"]) {
    test(
        `descriptor-owned cleanup handles a ${target}`,
        async () => {
            const replace = target.startsWith("replaced");
            const parent = await mkdtemp("/tmp/outliner-review-cleanup-test-");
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
