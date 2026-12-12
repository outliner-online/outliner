import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

/** @feature ENV-c4e21a7b
 *  Title: Non-Firebase containers use Node.js 26 LTS
 *  Source: docs/dev-features/env-node-container-lts-26-c4e21a7b.yaml
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

test("production, debug, and every on-prem stage use the compatible Node 26 image", () => {
    for (const file of ["server/Dockerfile", "server/Dockerfile.debug"]) {
        expect(read(file).match(/^FROM\s+node:26-bookworm-slim(?:\s|$)/gm)).toHaveLength(1);
    }

    expect(read("Dockerfile.onprem").match(/^FROM\s+node:26-bookworm-slim(?:\s|$)/gm)).toHaveLength(3);
});

test("Firebase emulator container remains on its supported Node 22 image", () => {
    const firebaseImages = [...read("firebase/Dockerfile").matchAll(/^FROM\s+(\S+)/gm)].map((match) => match[1]);
    expect(firebaseImages).toEqual(["node:22-slim"]);
    expect(JSON.parse(read("functions/package.json")).engines.node).toBe("22");
});

test("container smoke checks reject a Node major other than 26", () => {
    const serverWorkflow = read(".github/workflows/ci-docker-build.yml");
    expect(serverWorkflow.match(/process\.versions\.node\.split\('\.'\)\[0\] !== '26'/g)).toHaveLength(3);
    expect(serverWorkflow).toMatch(
        /docker run -d --name yjs-ws-server-smoke[\s\S]*fetch\('http:\/\/127\.0\.0\.1:7093\/health'\)/,
    );
    expect(serverWorkflow).not.toMatch(
        /docker run -d --name yjs-ws-server-smoke[\s\S]{0,500}OUTLINER_DEPLOYMENT_MODE=onprem/,
    );
    expect(serverWorkflow).toMatch(/fetch\('http:\/\/127\.0\.0\.1:7093\/api\/deployment'\)/);
    expect(serverWorkflow).toMatch(/body\.deploymentMode !== 'cloud'/);
    expect(serverWorkflow).toMatch(/Cloud server exited before becoming ready/);

    const onpremDockerfile = read("Dockerfile.onprem");
    expect(onpremDockerfile).toMatch(/HEALTHCHECK[\s\S]*process\.versions\.node\.split\('\.'\)\[0\]!==\'26\'/);

    const onpremSmoke = read("scripts/test-onprem-compose.sh");
    expect(onpremSmoke).toMatch(/exec -T app node -e[\s\\\n]+.*process\.versions\.node\.split\('\.'\)\[0\] !== '26'/);
});

for (const [script, nodeGate] of [
    ["node26-data-smoke.mjs", 'assert.equal(process.versions.node, "26.13.0");'],
    ["node26-committed-image-smoke.mjs", 'assert.equal(process.versions.node.split(".")[0], "26");'],
]) {
    const source = read(`scripts/ci/${script}`);
    // Run the actual SQLite section on the test runtime; the full CI scripts
    // retain their strict Node gates and subsequent PGlite/parser checks.
    const gateStart = source.indexOf(nodeGate);
    const sqliteStart = source.indexOf("const serverRequire");
    const sqliteEnd = source.indexOf("const { PGlite }");
    test(`${script} retains its Node gate and SQL engine checks`, () => {
        expect(gateStart).toBeGreaterThan(0);
        expect(sqliteStart).toBeGreaterThan(gateStart);
        expect(sqliteEnd).toBeGreaterThan(sqliteStart);
        expect(source).toContain(
            'assert.equal((await database.query("SELECT 42::integer AS value")).rows[0].value, 42)',
        );
        expect(source).toContain("assert.ok(ast.stmts[0].stmt.SelectStmt)");
    });

    for (const topology of ["shared", "split"]) {
        const failures = topology === "shared"
            ? ["none"]
            : ["none", "server-missing", "hocuspocus-missing", "server-invalid", "hocuspocus-invalid"];
        for (const failure of failures) {
            test(`${script}: ${topology} SQLite with ${failure}`, () => {
                const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "node26-sqlite-"));
                try {
                    const modules = path.join(temporary, "server/node_modules");
                    const extension = path.join(modules, "@hocuspocus/extension-sqlite");
                    fs.mkdirSync(modules, { recursive: true });
                    fs.copyFileSync(path.join(root, "server/package.json"),
                        path.join(temporary, "server/package.json"));
                    // Copy real installed packages and native bindings, with no database mocks.
                    for (const name of ["better-sqlite3", "@hocuspocus/extension-sqlite"]) {
                        const packageRoot = fs.realpathSync(path.join(root, "server/node_modules", name));
                        fs.cpSync(packageRoot, path.join(modules, name), { recursive: true });
                    }
                    // Keep dependencies in their intact installed layout (including
                    // transitives), linking only those declared by this SQLite release.
                    const installedSqlite = createRequire(
                        path.join(root, "server/node_modules/better-sqlite3/package.json"),
                    );
                    const sqliteMetadata = JSON.parse(
                        fs.readFileSync(installedSqlite.resolve("./package.json"), "utf8"),
                    );
                    for (const name of Object.keys(sqliteMetadata.dependencies ?? {})) {
                        const dependencyRoot = path.dirname(installedSqlite.resolve(`${name}/package.json`));
                        const destination = path.join(modules, name);
                        fs.mkdirSync(path.dirname(destination), { recursive: true });
                        fs.symlinkSync(dependencyRoot, destination, "dir");
                    }
                    fs.rmSync(path.join(extension, "node_modules"), { recursive: true, force: true });
                    if (topology === "split") {
                        fs.cpSync(path.join(modules, "better-sqlite3"),
                            path.join(extension, "node_modules/better-sqlite3"), {
                            recursive: true,
                        });
                    }
                    const server = createRequire(path.join(temporary, "server/package.json"));
                    const hocuspocus = createRequire(server.resolve("@hocuspocus/extension-sqlite"));
                    expect(server.resolve("better-sqlite3") === hocuspocus.resolve("better-sqlite3")).toBe(
                        topology === "shared",
                    );
                    if (failure !== "none") {
                        const consumer = failure.startsWith("server-") ? server : hocuspocus;
                        const sqliteRoot = path.dirname(consumer.resolve("better-sqlite3/package.json"));
                        const bindings = fs.readdirSync(sqliteRoot, { recursive: true, encoding: "utf8" })
                            .filter((file) => file.endsWith(".node"));
                        expect(bindings.length).toBeGreaterThan(0);
                        for (const binding of bindings) {
                            const file = path.join(sqliteRoot, binding);
                            fs.unlinkSync(file);
                            if (failure.endsWith("invalid")) {
                                fs.writeFileSync(file, "invalid native binding", { flag: "wx" });
                            }
                        }
                    }
                    const result = spawnSync(process.execPath, [
                        "--input-type=module",
                        "--eval",
                        source.slice(0, gateStart) + source.slice(sqliteStart, sqliteEnd),
                    ], { cwd: temporary, encoding: "utf8", timeout: 30000 });
                    expect(result.error).toBeUndefined();
                    expect(result.signal).toBeNull();
                    expect(result.status, result.stderr).toBe(failure === "none" ? 0 : 1);
                    expect(result.stdout).toBe(
                        failure === "none"
                            ? "server SQLite read/write passed\nhocuspocus SQLite read/write passed\n"
                            : failure.startsWith("hocuspocus-")
                            ? "server SQLite read/write passed\n"
                            : "",
                    );
                } finally {
                    fs.rmSync(temporary, { recursive: true, force: true });
                }
            });
        }
    }
}
