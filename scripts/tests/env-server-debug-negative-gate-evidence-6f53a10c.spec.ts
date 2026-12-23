import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
    createEvidenceRecorder,
    findMatchingRun,
    negativeGateEvidenceRecord,
    observationBudget,
    observeVerifyRecordAndDelete,
    runNegativeGateScenarios,
    verifyNegativeGateEvidence,
} from "../ci/verify-server-debug-image-negative-gates.mjs";

/** @feature ENV-6f53a10c
 *  Title: Bounded optional server debug cache export
 *  Source: docs/dev-features/cic-server-debug-cache-export-bounded-6f53a10c.yaml
 */

const sourceSha = "a".repeat(40);

const names = {
    build: "Build server debug image",
    cache: "Export server debug image cache",
    diagnostic: "Report incomplete server debug image cache export",
    native: "Verify native modules load in the built image",
    offline: "Verify both SQLite bindings and SQL engines in the debug image",
    oracle: "Verify controlled server debug-image outcome",
    upload: "Upload server debug-image control evidence",
};

function evidence(scenario: string) {
    const conclusions: Record<string, string> = {
        "Checkout repository": "success",
        [`Verify immutable source revision ${sourceSha}`]: "success",
        "Set up Docker Buildx": "success",
        [names.build]: scenario === "build-failure" ? "failure" : "success",
        [names.cache]: scenario === "build-failure" ? "skipped" : "success",
        [names.diagnostic]: "skipped",
        [names.native]: scenario === "build-failure"
            ? "skipped"
            : scenario === "native-smoke-failure"
            ? "failure"
            : "success",
        [names.offline]: scenario === "build-failure"
            ? "skipped"
            : scenario === "offline-smoke-failure"
            ? "failure"
            : "success",
        [names.oracle]: "success",
        [names.upload]: "success",
    };
    return {
        run: {
            id: 123,
            run_attempt: 1,
            head_sha: "abc",
            head_branch: "main",
            event: "workflow_dispatch",
            path: ".github/workflows/firefox-selection-diagnostic.yml",
            status: "completed",
            conclusion: "failure",
        },
        jobs: [{
            id: 456,
            run_id: 123,
            run_attempt: 1,
            head_sha: "abc",
            status: "completed",
            name: `Build server debug image (${scenario})`,
            conclusion: "failure",
            steps: Object.entries(conclusions).map(([name, conclusion]) => ({ name, conclusion })),
        }],
    };
}

function listing(jobs: ReturnType<typeof evidence>["jobs"]) {
    return { total_count: jobs.length, jobs };
}

function setStep(jobs: ReturnType<typeof evidence>["jobs"], name: string, conclusion: string) {
    jobs[0].steps.find((step) => step.name === name)!.conclusion = conclusion;
}

describe("unmasked server debug-image gate evidence", () => {
    test.each(["build-failure", "native-smoke-failure", "offline-smoke-failure"])(
        "accepts the intended %s native failure with a successful oracle",
        (scenario) => {
            const { run, jobs } = evidence(scenario);
            expect(() => verifyNegativeGateEvidence(scenario, run, jobs, sourceSha)).not.toThrow();
        },
    );

    test("accepts the native job name returned through the diagnostic reusable-workflow caller", () => {
        const { run, jobs } = evidence("build-failure");
        jobs[0].name = `run-debug-gate / ${jobs[0].name}`;
        expect(() => verifyNegativeGateEvidence("build-failure", run, jobs, sourceSha)).not.toThrow();
    });

    test("retains the native run, job, and step conclusions as parent evidence", () => {
        const { run, jobs } = evidence("native-smoke-failure");
        Object.assign(run, { id: 123, run_attempt: 2, head_sha: "abc" });
        Object.assign(jobs[0], { id: 456, run_attempt: 2 });
        const record = negativeGateEvidenceRecord("native-smoke-failure", run, jobs, sourceSha);
        expect(record).toMatchObject({
            scenario: "native-smoke-failure",
            runId: 123,
            runAttempt: 2,
            headSha: "abc",
            workflowConclusion: "failure",
            job: {
                id: 456,
                conclusion: "failure",
                steps: {
                    [names.build]: "success",
                    [names.native]: "failure",
                    [names.offline]: "success",
                    [names.oracle]: "success",
                },
            },
        });
    });

    test("rejects a wrong failure even when the workflow and native job are red", () => {
        const { run, jobs } = evidence("native-smoke-failure");
        setStep(jobs, names.native, "success");
        setStep(jobs, names.upload, "failure");
        expect(() => verifyNegativeGateEvidence("native-smoke-failure", run, jobs, sourceSha)).toThrow(
            /Upload server debug-image control evidence concluded failure, expected success/,
        );
    });

    test("rejects a failed scenario oracle and incorrect sibling outcome", () => {
        const { run, jobs } = evidence("offline-smoke-failure");
        setStep(jobs, names.oracle, "failure");
        expect(() => verifyNegativeGateEvidence("offline-smoke-failure", run, jobs, sourceSha)).toThrow(
            /Verify controlled server debug-image outcome concluded failure, expected success/,
        );

        setStep(jobs, names.oracle, "success");
        setStep(jobs, names.native, "failure");
        expect(() => verifyNegativeGateEvidence("offline-smoke-failure", run, jobs, sourceSha)).toThrow(
            /Verify native modules load in the built image concluded failure, expected success/,
        );
    });

    test.each(["native-smoke-failure", "offline-smoke-failure"])(
        "accepts a masked optional cache failure alongside the intended %s",
        (scenario) => {
            const { run, jobs } = evidence(scenario);
            // GitHub's Jobs API masks the continue-on-error export failure as
            // success; the successful diagnostic preserves the raw outcome.
            setStep(jobs, names.cache, "success");
            setStep(jobs, names.diagnostic, "success");
            expect(() => verifyNegativeGateEvidence(scenario, run, jobs, sourceSha)).not.toThrow();
        },
    );

    test.each([
        ["cancelled", "success"],
        ["skipped", "success"],
        ["success", "failure"],
        ["success", "cancelled"],
    ])("rejects cache %s with diagnostic %s", (cache, diagnostic) => {
        const { run, jobs } = evidence("native-smoke-failure");
        setStep(jobs, names.cache, cache);
        setStep(jobs, names.diagnostic, diagnostic);
        expect(() => verifyNegativeGateEvidence("native-smoke-failure", run, jobs, sourceSha)).toThrow(
            new RegExp(`cache ${cache} and diagnostic ${diagnostic} are inconsistent`),
        );
    });

    test("matches only the exact head and newly dispatched unique attempt", () => {
        const match = { verificationToken: "44-2-build-failure-nonce", diagnosticRef: "main", dispatchedAfter: 2_000 };
        const oldAttempt = {
            display_title: "Docker Build gate 44-2-build-failure-nonce",
            head_sha: "new",
            head_branch: "main",
            event: "workflow_dispatch",
            path: ".github/workflows/firefox-selection-diagnostic.yml",
            created_at: new Date(1_000).toISOString(),
        };
        const wrongHead = { ...oldAttempt, head_branch: "pr-branch", created_at: new Date(3_000).toISOString() };
        const current = { ...oldAttempt, created_at: new Date(3_000).toISOString() };
        expect(findMatchingRun([oldAttempt, wrongHead], match)).toBeUndefined();
        expect(findMatchingRun([oldAttempt, wrongHead, current], match)).toBe(current);
    });

    test("re-fetches delayed native evidence, records it, and only then deletes the run", async () => {
        const { run, jobs } = evidence("native-smoke-failure");
        const pendingJobs = structuredClone(jobs);
        pendingJobs[0].steps.find((step) => step.name === names.upload)!.conclusion = undefined as unknown as string;
        const responses = [listing([]), listing(pendingJobs), listing(jobs)];
        const events: string[] = [];
        const github = async (_path: string, init?: { method?: string; }) => {
            if (init?.method === "DELETE") {
                events.push("delete");
                return;
            }
            events.push("fetch");
            return responses.shift();
        };

        await expect(observeVerifyRecordAndDelete(github, "owner/repo", "native-smoke-failure", run, {
            attempts: 3,
            wait: async () => events.push("wait"),
            sourceSha,
            record: async () => events.push("record"),
        })).resolves.toMatchObject({ scenario: "native-smoke-failure", runId: 123 });
        expect(events).toEqual(["fetch", "wait", "fetch", "wait", "fetch", "record", "delete"]);
    });

    test("fails bounded observation with a scenario diagnostic and preserves the run", async () => {
        const { run } = evidence("build-failure");
        const calls: string[] = [];
        const github = async (path: string, init?: { method?: string; }) => {
            calls.push(init?.method ?? "GET");
            return path.includes("/jobs?") ? listing([]) : undefined;
        };

        await expect(observeVerifyRecordAndDelete(github, "owner/repo", "build-failure", run, {
            attempts: 2,
            wait: async () => undefined,
            sourceSha,
            record: async () => calls.push("record"),
        })).rejects.toThrow(
            "build-failure: timed out waiting for terminal native job evidence: matching native debug job is missing",
        );
        expect(calls).toEqual(["GET", "GET"]);
    });

    test("rejects invalid terminal evidence without recording or deleting it", async () => {
        const { run, jobs } = evidence("offline-smoke-failure");
        setStep(jobs, names.offline, "success");
        const events: string[] = [];
        const github = async (_path: string, init?: { method?: string; }) => {
            events.push(init?.method ?? "GET");
            return listing(jobs);
        };

        await expect(observeVerifyRecordAndDelete(github, "owner/repo", "offline-smoke-failure", run, {
            sourceSha,
            record: async () => events.push("record"),
        })).rejects.toThrow(
            /offline-smoke-failure: Verify both SQLite bindings and SQL engines in the debug image concluded success/,
        );
        expect(events).toEqual(["GET"]);
    });

    test.each([
        { run_attempt: 2 },
        { run_id: 124 },
        { head_sha: "other" },
        { run_attempt: undefined },
        { run_id: undefined },
        { head_sha: undefined },
        { id: 0 },
        { status: undefined },
    ])("rejects mismatching or invalid native evidence %j before effects", async (change) => {
        const { run, jobs } = evidence("build-failure");
        Object.assign(jobs[0], change);
        const events: string[] = [];
        const github = async (path: string, init?: { method?: string; }) => {
            events.push(init?.method ?? path);
            return listing(jobs);
        };
        await expect(observeVerifyRecordAndDelete(github, "owner/repo", "build-failure", run, {
            sourceSha,
            record: () => events.push("record"),
        })).rejects.toThrow(/build-failure: (invalid|.*mismatching)/);
        expect(events).toEqual(["/repos/owner/repo/actions/runs/123/attempts/1/jobs?per_page=100"]);
    });

    test.each(["duplicate job", "duplicate native name", "truncated", "missing count", "missing jobs"])(
        "rejects %s without recording or deleting",
        async (kind) => {
            const { run, jobs } = evidence("build-failure");
            const response = kind === "duplicate job"
                ? listing([...jobs, jobs[0]])
                : kind === "duplicate native name"
                ? listing([...jobs, { ...jobs[0], id: 457 }])
                : kind === "truncated"
                ? { jobs, total_count: 101 }
                : kind === "missing count"
                ? { jobs }
                : { total_count: 1 };
            const events: string[] = [];
            await expect(observeVerifyRecordAndDelete(async (_path: string, init?: { method?: string; }) => {
                events.push(init?.method ?? "GET");
                return response;
            }, "owner/repo", "build-failure", run, {
                sourceSha,
                record: () => events.push("record"),
            })).rejects.toThrow(/build-failure:/);
            expect(events).toEqual(["GET"]);
        },
    );

    test("waits for in-progress status even with a failure conclusion, using the pinned attempt", async () => {
        const { run, jobs } = evidence("build-failure");
        run.run_attempt = 2;
        jobs[0].run_attempt = 2;
        const pending = structuredClone(jobs);
        pending[0].status = "in_progress";
        const responses = [listing(pending), listing(jobs)];
        const events: string[] = [];
        await observeVerifyRecordAndDelete(async (path: string, init?: { method?: string; }) => {
            events.push(init?.method ?? path);
            // Mutating the caller's object must not redirect observation or deletion.
            run.id = 999;
            run.run_attempt = 3;
            return responses.shift();
        }, "owner/repo", "build-failure", run, {
            attempts: 2,
            wait: async () => {
                events.push("wait");
            },
            sourceSha,
            record: (record: { runId: number; runAttempt: number; }) => {
                expect(record).toMatchObject({ runId: 123, runAttempt: 2 });
                events.push("record");
            },
        });
        expect(events).toEqual([
            "/repos/owner/repo/actions/runs/123/attempts/2/jobs?per_page=100",
            "wait",
            "/repos/owner/repo/actions/runs/123/attempts/2/jobs?per_page=100",
            "record",
            "DELETE",
        ]);
    });

    test("keeps in-progress jobs pending through exhaustion despite terminal conclusions", async () => {
        const { run, jobs } = evidence("build-failure");
        jobs[0].status = "in_progress";
        const events: string[] = [];
        await expect(observeVerifyRecordAndDelete(async (_path: string, init?: { method?: string; }) => {
            events.push(init?.method ?? "GET");
            return listing(jobs);
        }, "owner/repo", "build-failure", run, {
            attempts: 2,
            wait: async () => undefined,
            sourceSha,
            record: () => events.push("record"),
        })).rejects.toThrow(/build-failure: timed out.*nonterminal \(in_progress\)/);
        expect(events).toEqual(["GET", "GET"]);
    });

    test("charges delayed API replies to the shared deadline and preserves the last unverified run", async () => {
        // The workflow anchored this deadline before a deliberately slow
        // four-minute checkout. The script must consume only the time left.
        let clock = 240_000;
        const deadlineAt = observationBudget.parentTimeoutMilliseconds
            - observationBudget.requiredReserveMilliseconds;
        let selectedScenario = "";
        let verificationToken = "";
        const deleted: string[] = [];
        const records: unknown[] = [];
        const github = async (path: string, init?: { method?: string; body?: string; }) => {
            // Every dispatch, discovery, completion, jobs read, response body,
            // and deletion consumes observable wall-clock budget.
            clock += 21_000;
            if (clock >= deadlineAt) throw new Error("GitHub API observation deadline exhausted");
            if (path.endsWith("/dispatches")) {
                const inputs = JSON.parse(init!.body!).inputs;
                selectedScenario = inputs["debug-verification-scenario"];
                verificationToken = inputs["verification-token"];
                return;
            }
            if (path.includes("/runs?")) {
                return {
                    total_count: 1,
                    workflow_runs: [{
                        ...evidence(selectedScenario).run,
                        display_title: `Docker Build gate ${verificationToken}`,
                        created_at: new Date(clock).toISOString(),
                    }],
                };
            }
            if (path.endsWith("/attempts/1")) return evidence(selectedScenario).run;
            if (path.endsWith("/jobs?per_page=100")) {
                return selectedScenario === "offline-smoke-failure"
                    ? listing([])
                    : listing(evidence(selectedScenario).jobs);
            }
            if (init?.method === "DELETE") {
                deleted.push(selectedScenario);
                return;
            }
            throw new Error(`Unexpected request ${path}`);
        };

        await expect(runNegativeGateScenarios({
            github,
            repository: "owner/repo",
            diagnosticRef: "main",
            headSha: sourceSha,
            parentRunId: "10",
            parentRunAttempt: "1",
            sourceSha,
            record: (record: unknown) => records.push(record),
            deadlineAt,
            now: () => clock,
            wait: async (milliseconds: number) => {
                clock += milliseconds;
            },
        })).rejects.toThrow(
            /offline-smoke-failure: observation deadline exhausted: terminal native job evidence is unresolved/,
        );
        expect(clock).toBeLessThan(observationBudget.parentTimeoutMilliseconds);
        expect(records).toHaveLength(2);
        expect(deleted).toEqual(["build-failure", "native-smoke-failure"]);
    });

    test("shared deadline names the queued third run and retains earlier verified evidence", async () => {
        const directory = mkdtempSync(join(tmpdir(), "negative-gate-completion-deadline-"));
        const filename = join(directory, "evidence.json");
        const fixtures = ["build-failure", "native-smoke-failure", "offline-smoke-failure"].map((scenario, index) => {
            const fixture = evidence(scenario);
            fixture.run.id += index;
            fixture.run.run_attempt += index;
            fixture.jobs[0].run_id = fixture.run.id;
            fixture.jobs[0].run_attempt = fixture.run.run_attempt;
            return { scenario, ...fixture };
        });
        const expected = fixtures.slice(0, 2).map(({ scenario, run, jobs }) =>
            negativeGateEvidenceRecord(scenario, run, jobs, sourceSha)
        );
        const events: string[] = [];
        let selected = fixtures[0];
        let verificationToken = "";
        let clock = 0;
        let retained = "";
        const deadlineAt = observationBudget.parentTimeoutMilliseconds
            - observationBudget.requiredReserveMilliseconds;
        // Local functional fixture: all requests are handled here, without a transport.
        const github = async (path: string, init?: { method?: string; body?: string; }) => {
            events.push(`${init?.method ?? "GET"} ${path}`);
            if (path.endsWith("/dispatches")) {
                const inputs = JSON.parse(init!.body!).inputs;
                selected = fixtures.find(({ scenario }) => scenario === inputs["debug-verification-scenario"])!;
                verificationToken = inputs["verification-token"];
                return;
            }
            const { run, jobs } = selected;
            if (path.includes("/runs?")) {
                return {
                    total_count: 1,
                    workflow_runs: [{
                        ...run,
                        status: "in_progress",
                        display_title: `Docker Build gate ${verificationToken}`,
                        created_at: new Date(clock).toISOString(),
                    }],
                };
            }
            if (path === `/repos/owner/repo/actions/runs/${run.id}/attempts/${run.run_attempt}`) {
                return selected.scenario === "offline-smoke-failure" ? { ...run, status: "in_progress" } : run;
            }
            if (path.endsWith("/jobs?per_page=100")) {
                if (selected.scenario === "offline-smoke-failure") {
                    return listing(jobs.map((job) => ({ ...job, status: "queued", conclusion: "", steps: [] })));
                }
                return listing(jobs);
            }
            if (init?.method === "DELETE") {
                expect(path).toBe(`/repos/owner/repo/actions/runs/${run.id}`);
                retained = readFileSync(filename, "utf8");
                expect(JSON.parse(retained)).toEqual(expected.slice(0, fixtures.indexOf(selected) + 1));
                return;
            }
            throw new Error(`Unexpected request ${path}`);
        };
        try {
            await expect(runNegativeGateScenarios({
                github,
                repository: "owner/repo",
                diagnosticRef: "main",
                headSha: sourceSha,
                parentRunId: "10",
                parentRunAttempt: "1",
                sourceSha,
                record: createEvidenceRecorder(filename),
                deadlineAt,
                now: () => clock,
                wait: async (milliseconds: number) => {
                    clock += milliseconds;
                },
            })).rejects.toEqual(new Error(
                "offline-smoke-failure: observation deadline exhausted: "
                    + "terminal workflow-run evidence is unresolved: dispatched run 125 attempt 3; "
                    + "last proven stage=queued (native debug job 456 is queued)",
            ));
            expect(clock).toBe(deadlineAt);
            expect(JSON.parse(readFileSync(filename, "utf8"))).toEqual(expected);
            expect(readFileSync(filename, "utf8")).toBe(retained);
            expect(readdirSync(directory)).toEqual(["evidence.json"]);
            const dispatch = "POST /repos/owner/repo/actions/workflows/firefox-selection-diagnostic.yml/dispatches";
            const discovery = "GET /repos/owner/repo/actions/workflows/firefox-selection-diagnostic.yml/runs?"
                + new URLSearchParams({
                    event: "workflow_dispatch",
                    branch: "main",
                    created: ">=" + new Date(-1000).toISOString(),
                    per_page: "100",
                }) + "&page=1";
            const earlierEvents = fixtures.slice(0, 2).flatMap(({ run }) => [
                dispatch,
                discovery,
                "GET /repos/owner/repo/actions/runs/" + run.id + "/attempts/" + run.run_attempt,
                "GET /repos/owner/repo/actions/runs/" + run.id + "/attempts/" + run.run_attempt + "/jobs?per_page=100",
                "DELETE /repos/owner/repo/actions/runs/" + run.id,
            ]);
            expect(events.slice(0, earlierEvents.length)).toEqual(earlierEvents);
            const pendingEvents = events.slice(earlierEvents.length);
            expect(pendingEvents.slice(0, 2)).toEqual([dispatch, discovery]);
            const runPath = "GET /repos/owner/repo/actions/runs/125/attempts/3";
            const jobsPath = runPath + "/jobs?per_page=100";
            expect(pendingEvents.slice(2).every((event) => event === runPath || event === jobsPath)).toBe(true);
            expect(pendingEvents.filter((event) => event === runPath)).toHaveLength(
                deadlineAt / observationBudget.runCompletion.intervalMilliseconds,
            );
            expect(pendingEvents.filter((event) => event === jobsPath).length).toBeLessThanOrEqual(
                Math.ceil(deadlineAt / observationBudget.runCompletion.nativeJobIntervalMilliseconds) + 1,
            );
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("production recorder atomically persists before deletion and retains evidence after later failure", async () => {
        const directory = mkdtempSync(join(tmpdir(), "negative-gate-evidence-"));
        const filename = join(directory, "evidence.json");
        const record = createEvidenceRecorder(filename);
        const events: string[] = [];
        try {
            for (const scenario of ["build-failure", "native-smoke-failure"]) {
                const { run, jobs } = evidence(scenario);
                await observeVerifyRecordAndDelete(async (path: string, init?: { method?: string; }) => {
                    if (init?.method === "DELETE") {
                        expect(path).toBe("/repos/owner/repo/actions/runs/123");
                        const saved = JSON.parse(readFileSync(filename, "utf8"));
                        expect(saved).toHaveLength(events.length + 1);
                        expect(saved.at(-1)).toEqual(negativeGateEvidenceRecord(scenario, run, jobs, sourceSha));
                        expect(readdirSync(directory)).toEqual(["evidence.json"]);
                        events.push("delete");
                    }
                    return listing(jobs);
                }, "owner/repo", scenario, run, { record, sourceSha });
            }
            const saved = readFileSync(filename, "utf8");
            const { run, jobs } = evidence("offline-smoke-failure");
            setStep(jobs, names.oracle, "failure");
            await expect(observeVerifyRecordAndDelete(async (_path: string, init?: { method?: string; }) => {
                expect(init?.method).toBeUndefined();
                return listing(jobs);
            }, "owner/repo", "offline-smoke-failure", run, { record, sourceSha })).rejects.toThrow(/expected success/);
            expect(readFileSync(filename, "utf8")).toBe(saved);
            expect(events).toEqual(["delete", "delete"]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("production main writes before simulated deletion and exits failed with earlier evidence retained", () => {
        const directory = mkdtempSync(join(tmpdir(), "negative-gate-main-"));
        const preload = join(directory, "controlled-fetch.mjs");
        const first = evidence("build-failure");
        const second = evidence("native-smoke-failure");
        second.jobs[0].run_attempt = 2;
        // Local transport fixture only: every fetch is intercepted, with no network fallback.
        writeFileSync(preload, `
            import assert from "node:assert/strict";
            import fs from "node:fs";
            const first = ${JSON.stringify(first)};
            const second = ${JSON.stringify(second)};
            let selected;
            let title;
            const calls = [];
            globalThis.fetch = async (url, init) => {
                const path = new URL(url).pathname + new URL(url).search;
                calls.push([path, init.method ?? "GET"]);
                fs.writeFileSync("calls.json", JSON.stringify(calls));
                let data;
                if (path.endsWith("/dispatches")) {
                    const inputs = JSON.parse(init.body).inputs;
                    selected = inputs["debug-verification-scenario"] === "build-failure" ? first : second;
                    title = "Docker Build gate " + inputs["verification-token"];
                    return { status: 204 };
                } else if (path.includes("/runs?")) {
                    data = { total_count: 1, workflow_runs: [{ ...selected.run, display_title: title,
                        created_at: new Date().toISOString() }] };
                } else if (path === "/repos/owner/repo/actions/runs/123/attempts/1") {
                    data = selected.run;
                } else if (path === "/repos/owner/repo/actions/runs/123/attempts/1/jobs?per_page=100") {
                    data = { total_count: selected.jobs.length, jobs: selected.jobs };
                } else if (path === "/repos/owner/repo/actions/runs/123" && init.method === "DELETE") {
                    const saved = JSON.parse(fs.readFileSync("job_logs/server-debug-image-negative-gates.json", "utf8"));
                    assert.equal(saved.length, 1);
                    assert.equal(saved[0].scenario, "build-failure");
                    assert.equal(saved[0].runAttempt, 1);
                    return { status: 204 };
                } else {
                    throw new Error("Unexpected fixture request: " + path);
                }
                return { status: 200, ok: true, json: async () => data };
            };
        `);
        try {
            const script = fileURLToPath(
                new URL("../ci/verify-server-debug-image-negative-gates.mjs", import.meta.url),
            );
            const output = openSync(join(directory, "process.log"), "w");
            let result;
            try {
                result = spawnSync(process.execPath, ["--import", preload, script], {
                    cwd: directory,
                    stdio: ["ignore", output, output],
                    timeout: 5_000,
                    env: {
                        ...process.env,
                        REPOSITORY: "owner/repo",
                        DIAGNOSTIC_REF: "main",
                        HEAD_SHA: sourceSha,
                        PARENT_RUN_ID: "44",
                        PARENT_RUN_ATTEMPT: "1",
                        NEGATIVE_GATE_OBSERVATION_DEADLINE_MS: String(Date.now() + 60_000),
                        GH_TOKEN: "local-fixture",
                    },
                });
            } finally {
                closeSync(output);
            }
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(1);
            expect(readFileSync(join(directory, "process.log"), "utf8")).toContain(
                "native-smoke-failure: invalid, duplicate, or mismatching",
            );
            const saved = JSON.parse(
                readFileSync(join(directory, "job_logs/server-debug-image-negative-gates.json"), "utf8"),
            );
            expect(saved).toEqual([negativeGateEvidenceRecord("build-failure", first.run, first.jobs, sourceSha)]);
            const calls = JSON.parse(readFileSync(join(directory, "calls.json"), "utf8"));
            expect(calls.filter((call: string[]) => call[1] === "DELETE")).toHaveLength(1);
            expect(calls.filter((call: string[]) => call[0].endsWith("/dispatches"))).toHaveLength(2);
            expect(calls).toHaveLength(9);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("production recording failure prevents deletion", async () => {
        const directory = mkdtempSync(join(tmpdir(), "negative-gate-write-failure-"));
        const filename = join(directory, "blocked");
        mkdirSync(filename);
        const { run, jobs } = evidence("build-failure");
        const events: string[] = [];
        try {
            await expect(observeVerifyRecordAndDelete(async (_path: string, init?: { method?: string; }) => {
                events.push(init?.method ?? "GET");
                return listing(jobs);
            }, "owner/repo", "build-failure", run, {
                sourceSha,
                record: createEvidenceRecorder(filename),
            })).rejects.toThrow();
            expect(events).toEqual(["GET"]);
            expect(readdirSync(directory)).toEqual(["blocked"]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("leaves an explicit three-scenario reserve inside the parent timeout", () => {
        const workflow = readFileSync(new URL("../../.github/workflows/ci-docker-build.yml", import.meta.url), "utf8");
        const parentJob = workflow.match(
            /  verify-server-debug-image-negative-gates:\n(?<job>[\s\S]*?)(?=\n  [a-z][^\n]*:\n|$)/,
        )?.groups?.job;
        expect(parentJob).toContain(
            `timeout-minutes: ${observationBudget.parentTimeoutMilliseconds / 60_000}`,
        );
        const deadlineStep = "name: Establish server debug-image observation deadline";
        expect(parentJob).toContain(deadlineStep);
        expect(parentJob!.indexOf(deadlineStep)).toBeLessThan(parentJob!.indexOf("name: Checkout repository"));
        expect(parentJob).toContain(
            `+ ${observationBudget.parentTimeoutMilliseconds - observationBudget.requiredReserveMilliseconds}))`,
        );
        expect(parentJob).toContain("name: Upload server debug-image negative-gate evidence\n        if: always()");
        expect(parentJob).not.toContain("continue-on-error:");
        const script = readFileSync(new URL("../ci/verify-server-debug-image-negative-gates.mjs", import.meta.url),
            "utf8");
        expect(script).toContain("const record = createEvidenceRecorder();");
        expect(observationBudget.parentTimeoutMilliseconds).toBe(15 * 60_000);
        expect(
            observationBudget.parentTimeoutMilliseconds - observationBudget.requiredReserveMilliseconds,
        ).toBe(12 * 60_000);
    });
});
