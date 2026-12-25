import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

/** @feature ENV-6143b17c */
const sourceSha = "abf2c68001a02b58f05e0c95ec60a47b6fb5055b";
const runIds = [100, 51777053249, 102];

test.each([
    ["short", 0, 2, 1, "native-smoke-failure: observed intended blocking failure in diagnostic run 51777053249"],
    ["pages", 0, 3, 1, "native-smoke-failure: observed intended blocking failure in diagnostic run 51777053249"],
    ["persistent", 1, 5, 0, "last discovery observation inconclusive: incomplete listing"],
    ["ambiguous", 1, 2, 0, "Ambiguous native diagnostic dispatch identity"],
    ["foreign", 1, 5, 0, "observation deadline exhausted"],
    ["unverifiable", 1, 2, 1, "Upload server debug-image control evidence"],
] as const)("production discovery with %s responses", (mode, status, polls, childReads, diagnostic) => {
    const directory = mkdtempSync(join(tmpdir(), "negative-gate-discovery-"));
    try {
        const logfile = join(directory, "process.log");
        const output = openSync(logfile, "w");
        let result;
        try {
            result = spawnSync(process.execPath, [
                "--import",
                fileURLToPath(new URL("./fixtures/docker-negative-discovery-fetch.mjs", import.meta.url)),
                fileURLToPath(new URL("../ci/verify-server-debug-image-negative-gates.mjs", import.meta.url)),
            ], {
                cwd: directory,
                stdio: ["ignore", output, output],
                timeout: 5_000,
                env: {
                    DISCOVERY_FIXTURE_MODE: mode,
                    REPOSITORY: "fixture/outliner",
                    DIAGNOSTIC_REF: "main",
                    HEAD_SHA: sourceSha,
                    PARENT_RUN_ID: "51776743187",
                    PARENT_RUN_ATTEMPT: "1",
                    NEGATIVE_GATE_OBSERVATION_DEADLINE_MS: String(Date.now() + 60_000),
                    GH_TOKEN: "local-fixture",
                },
            });
        } finally {
            closeSync(output);
        }
        const log = readFileSync(logfile, "utf8");
        expect(result.error).toBeUndefined();
        expect(result.status, log).toBe(status);
        expect(log).toContain(diagnostic);
        const calls: [string, string][] = JSON.parse(readFileSync(join(directory, "calls.json"), "utf8"));
        const expectedIds = status === 0 ? runIds : runIds.slice(0, 1);
        expect(calls.filter(([method]) => method === "POST")).toHaveLength(status === 0 ? 3 : 2);
        expect(calls.filter(([method]) => method === "DELETE").map(([, path]) => path)).toEqual(
            expectedIds.map(id => "/repos/fixture/outliner/actions/runs/" + id),
        );
        const secondDispatch = calls.findIndex(([method], index) => method === "POST" && index > 0);
        const nativeCalls = calls.slice(secondDispatch + 1);
        const nextDispatch = nativeCalls.findIndex(([method]) => method === "POST");
        const nativeReads = (nextDispatch === -1 ? nativeCalls : nativeCalls.slice(0, nextDispatch))
            .filter(([method]) => method === "GET").map(([, path]) => path);
        const pages = mode === "pages" ? ["1", "2", "1"] : Array<string>(polls).fill("1");
        const attempt = "/repos/fixture/outliner/actions/runs/51777053249/attempts/1";
        expect(
            nativeReads.map(path =>
                path.includes("/runs?") ? new URLSearchParams(path.split("?")[1]).get("page") : path
            ),
        ).toEqual([...pages, ...(childReads ? [attempt, attempt + "/jobs?per_page=100"] : [])]);
        const evidence = JSON.parse(
            readFileSync(join(directory, "job_logs/server-debug-image-negative-gates.json"), "utf8"),
        );
        expect(evidence.map((entry: { runId: number; }) => entry.runId)).toEqual(expectedIds);
        if (status === 0) {
            expect(evidence[1]).toMatchObject({
                scenario: "native-smoke-failure",
                runAttempt: 1,
                sourceSha,
                job: { id: 160067532885, conclusion: "failure" },
            });
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
