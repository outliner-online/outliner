import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";

/** Execute the real workflow initializer against a disposable native checkout. */
export function assertNativeEvidencePaths(root: string, job: {
    env: Record<string, string>;
    steps: { name?: string; run?: string; }[];
}): void {
    const step = job.steps.find(value => value.name === "Initialize execution evidence");
    expect(step?.run).toBeTypeOf("string");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "outliner-evidence-"));
    const paths = new Set<string>();
    try {
        fs.mkdirSync(path.join(directory, "client"));
        fs.copyFileSync(path.join(root, "client/package-lock.json"), path.join(directory, "client/package-lock.json"));
        for (const project of ["firefox-selection-core-4", "firefox-selection-basic"]) {
            for (const runId of ["123", "124"]) {
                for (const runAttempt of ["1", "2"]) {
                    const executionId = `${runId}-${runAttempt}`;
                    const environment = path.join(directory, `env-${project}-${executionId}`);
                    const result = spawnSync("bash", ["-euo", "pipefail", "-c",
                        step!.run!.replaceAll("${{ matrix.project }}", project)], {
                        cwd: directory,
                        env: {
                            ...process.env,
                            GITHUB_ENV: environment,
                            GITHUB_WORKSPACE: "/host/workspace/not-mounted-in-container",
                            GITHUB_RUN_ID: runId,
                            GITHUB_RUN_ATTEMPT: runAttempt,
                            GITHUB_SHA: "a".repeat(40),
                            E2E_PROJECT: project,
                            E2E_BROWSER: "firefox",
                            E2E_EXECUTION_ID: executionId,
                        },
                        encoding: "utf8",
                        timeout: 10000,
                    });
                    expect(result.status, result.stderr || String(result.error || "")).toBe(0);
                    const values = Object.fromEntries(
                        fs.readFileSync(environment, "utf8").trim().split("\n").map(line => {
                            const separator = line.indexOf("=");
                            return [line.slice(0, separator), line.slice(separator + 1)];
                        }),
                    );
                    const expected = {
                        E2E_EXECUTION_REPORT: `e2e-${project}-${executionId}.execution.json`,
                        E2E_EXPECTED_COLLECTION: `expected-${project}-${executionId}.json`,
                        E2E_BROWSER_RUNTIME_REPORT: `browser-runtime-${project}-${executionId}.json`,
                    };
                    expect(Object.keys(values).sort()).toEqual(Object.keys(expected).sort());
                    for (const [name, file] of Object.entries(expected)) {
                        expect(job.env[name]).toBeUndefined();
                        expect(values[name]).toBe(path.join(directory, "job_logs", file));
                        expect(paths.has(values[name])).toBe(false);
                        paths.add(values[name]);
                    }
                    const context = JSON.parse(
                        fs.readFileSync(path.join(directory, "job_logs/execution-context.json"), "utf8"),
                    );
                    expect(context).toMatchObject({
                        project,
                        ciShard: project,
                        browserEngine: "firefox",
                        executionId,
                        runId,
                        runAttempt,
                        commit: "a".repeat(40),
                        status: "setup",
                    });
                }
            }
        }
        expect(paths.size).toBe(24);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
