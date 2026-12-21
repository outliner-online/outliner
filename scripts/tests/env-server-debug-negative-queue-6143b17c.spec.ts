import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
    createEvidenceRecorder,
    observationBudget,
    runNegativeGateScenarios,
} from "../ci/verify-server-debug-image-negative-gates.mjs";

/** @feature ENV-6143b17c
 * Source: docs/dev-features/cic-server-debug-negative-queue-6143b17c.yaml
 * A local API transcript and fake clock exercise the real parent orchestration.
 */
const sourceSha = "a".repeat(40);
const deadlineAt = 12 * 60_000;
const queueMilliseconds = 4 * 60_000;
const terminalAt = queueMilliseconds + 20_000;
const scenarios = ["build-failure", "native-smoke-failure", "offline-smoke-failure"];
type Mode =
    | "valid"
    | "slow-discovery"
    | "missing-dispatch"
    | "queued"
    | "started"
    | "unavailable"
    | "wrong-attempt"
    | "unexpected-success"
    | "frozen"
    | "late-response"
    | "workflow-queued"
    | "started-then-unavailable";

function nativeEvidence(scenario: string, index: number) {
    const conclusions = [
        ["Checkout repository", "success"],
        ["Verify immutable source revision " + sourceSha, "success"],
        ["Set up Docker Buildx", "success"],
        ["Build server debug image", scenario === "build-failure" ? "failure" : "success"],
        ["Export server debug image cache", scenario === "build-failure" ? "skipped" : "success"],
        ["Report incomplete server debug image cache export", "skipped"],
        ["Verify native modules load in the built image",
            scenario === "build-failure" ? "skipped" : scenario === "native-smoke-failure" ? "failure" : "success"],
        ["Verify both SQLite bindings and SQL engines in the debug image",
            scenario === "build-failure" ? "skipped" : scenario === "offline-smoke-failure" ? "failure" : "success"],
        ["Verify controlled server debug-image outcome", "success"],
        ["Upload server debug-image control evidence", "success"],
    ];
    const run = {
        id: 700 + index,
        run_attempt: 1,
        head_sha: "d".repeat(40),
        head_branch: "main",
        event: "workflow_dispatch",
        path: ".github/workflows/firefox-selection-diagnostic.yml",
        status: "completed",
        conclusion: "failure",
    };
    const job = {
        id: 900 + index,
        run_id: run.id,
        run_attempt: run.run_attempt,
        head_sha: run.head_sha,
        name: "Build server debug image (" + scenario + ")",
        status: "completed",
        conclusion: "failure",
        steps: conclusions.map(([name, conclusion]) => ({ name, conclusion, status: "completed" })),
    };
    return { run, job };
}

function parentFixture(mode: Mode, finalJobsResponse?: { scenarioIndex: number; returnedAt: number; }) {
    const directory = mkdtempSync(join(tmpdir(), "negative-gate-queue-"));
    const filename = join(directory, "evidence.json");
    const record = createEvidenceRecorder(filename);
    let clock = 0;
    let selected = 0;
    let createdAt = 0;
    let verificationToken = "";
    const dispatches: string[] = [];
    const deletes: number[] = [];
    const requests: { path: string; method: string; at: number; }[] = [];
    const records: { scenario: string; runId: number; at: number; }[] = [];
    const github = async (path: string, init?: { method?: string; body?: string; }) => {
        expect(clock).toBeLessThan(deadlineAt);
        requests.push({ path, method: init?.method ?? "GET", at: clock });
        if (path.endsWith("/dispatches")) {
            const dispatch = JSON.parse(init!.body!);
            expect(dispatch.ref).toBe("main");
            expect(dispatch.inputs.revision).toBe(sourceSha);
            expect(dispatch.inputs["debug-source-sha"]).toBe(sourceSha);
            selected = scenarios.indexOf(dispatch.inputs["debug-verification-scenario"]);
            expect(selected).toBeGreaterThanOrEqual(0);
            dispatches.push(scenarios[selected]);
            verificationToken = dispatch.inputs["verification-token"];
            createdAt = clock;
            return;
        }
        const { run, job } = nativeEvidence(scenarios[selected], selected);
        const terminal = selected > 0
            || (["valid", "slow-discovery", "missing-dispatch", "wrong-attempt", "unexpected-success", "late-response"]
                .includes(mode)
                && clock >= terminalAt);
        const pendingRun = {
            ...run,
            status: mode === "workflow-queued" || (mode === "started-then-unavailable" && clock >= 250_000)
                ? "queued"
                : "in_progress",
            conclusion: null,
            run_started_at: new Date(createdAt).toISOString(),
        };
        if (path.includes("/runs?")) {
            if (
                selected === 1
                && (mode === "missing-dispatch" || (mode === "slow-discovery" && clock - createdAt < 40_000))
            ) {
                return { workflow_runs: [] };
            }
            return {
                workflow_runs: [{
                    ...pendingRun,
                    display_title: "Docker Build gate " + verificationToken,
                    created_at: new Date(createdAt).toISOString(),
                }],
            };
        }
        const attemptPath = "/repos/owner/repo/actions/runs/" + run.id + "/attempts/1";
        if (path === attemptPath) {
            if (!terminal) return pendingRun;
            if (mode === "late-response" && selected === 0) clock = deadlineAt + 1;
            return {
                ...run,
                run_attempt: mode === "wrong-attempt" && selected === 0 ? 2 : 1,
                conclusion: mode === "unexpected-success" && selected === 0 ? "success" : "failure",
            };
        }
        if (path === attemptPath + "/jobs?per_page=100") {
            if (terminal) {
                // The response can finish after the request began. Acceptance
                // must still satisfy the parent's original absolute deadline.
                if (finalJobsResponse?.scenarioIndex === selected) clock = finalJobsResponse.returnedAt;
                return { total_count: 1, jobs: [job] };
            }
            if (
                mode === "unavailable" || mode === "workflow-queued"
                || (mode === "started-then-unavailable" && clock >= 250_000)
            ) {
                return { total_count: 0, jobs: [] };
            }
            const started = !["queued", "frozen"].includes(mode) && clock >= queueMilliseconds;
            // Native job 150700414033 was queued with a non-null started_at and
            // no runner. Preserve that real counterexample in this transcript.
            return {
                total_count: 1,
                jobs: [{
                    ...job,
                    status: started ? "in_progress" : "queued",
                    conclusion: null,
                    started_at: new Date(started ? queueMilliseconds : createdAt).toISOString(),
                    runner_id: started ? 42 : null,
                    steps: started ? [{ name: "Checkout repository", status: "in_progress", conclusion: null }] : [],
                }],
            };
        }
        if (init?.method === "DELETE") {
            expect(path).toBe("/repos/owner/repo/actions/runs/" + run.id);
            const saved = JSON.parse(readFileSync(filename, "utf8"));
            expect(saved.at(-1).runId).toBe(run.id);
            expect(saved.at(-1).sourceSha).toBe(sourceSha);
            deletes.push(run.id);
            return;
        }
        throw new Error("Unexpected API request " + path);
    };
    return {
        directory,
        filename,
        dispatches,
        deletes,
        requests,
        records,
        clock: () => clock,
        run: () => runNegativeGateScenarios({
            github,
            repository: "owner/repo",
            diagnosticRef: "main",
            headSha: sourceSha,
            parentRunId: "10",
            parentRunAttempt: "1",
            deadlineAt,
            now: () => clock,
            wait: async (milliseconds: number) => {
                expect(milliseconds).toBeGreaterThan(0);
                expect(milliseconds).toBeLessThanOrEqual(observationBudget.runCompletion.intervalMilliseconds);
                if (mode !== "frozen") clock += milliseconds;
            },
            record: (entry: { scenario: string; runId: number; }) => {
                // Observe expired writes instead of guarding the real recorder
                // here and accidentally hiding the production defect.
                record(entry);
                records.push({ scenario: entry.scenario, runId: entry.runId, at: clock });
            },
        }),
        cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
}

test("discovers the native smoke run after 40 seconds without redispatch", async () => {
    const fixture = parentFixture("slow-discovery");
    try {
        await fixture.run();
        expect(fixture.clock()).toBe(terminalAt + 40_000);
        expect(fixture.dispatches).toEqual(scenarios);
        expect(fixture.records.map(record => record.scenario)).toEqual(scenarios);
        expect(fixture.deletes).toEqual([700, 701, 702]);
    } finally {
        fixture.cleanup();
    }
});

test("missing native smoke dispatch consumes only the remaining shared budget", async () => {
    const fixture = parentFixture("missing-dispatch");
    try {
        await expect(fixture.run()).rejects.toThrow(
            /native-smoke-failure: observation deadline exhausted: .*was not discovered/,
        );
        expect(fixture.clock()).toBe(deadlineAt);
        expect(fixture.dispatches).toEqual(scenarios.slice(0, 2));
        expect(fixture.records.map(record => record.runId)).toEqual([700]);
        expect(fixture.deletes).toEqual([700]);
    } finally {
        fixture.cleanup();
    }
});

test("the real parent accepts one child after four queued minutes and records before deleting", async () => {
    const fixture = parentFixture("valid");
    try {
        await fixture.run();
        expect(fixture.clock()).toBe(terminalAt);
        expect(fixture.dispatches).toEqual(scenarios);
        expect(fixture.deletes).toEqual([700, 701, 702]);
        expect(fixture.records.map(record => record.scenario)).toEqual(scenarios);
        expect(fixture.records[0].at).toBeGreaterThanOrEqual(terminalAt);
        expect(fixture.records.every(record => record.at < deadlineAt)).toBe(true);
        expect(JSON.parse(readFileSync(fixture.filename, "utf8"))).toHaveLength(3);
        expect(fixture.requests.every(request => request.at < deadlineAt)).toBe(true);
    } finally {
        fixture.cleanup();
    }
});

test.each([
    ["queued", "last proven stage=queued"],
    ["started", "last proven stage=started-without-terminal"],
    ["unavailable", "last proven stage=evidence-unavailable"],
    ["workflow-queued", "last proven stage=evidence-unavailable"],
    ["started-then-unavailable", "last proven stage=started-without-terminal"],
] as const)("the shared deadline retains the proven %s state without redispatch or cleanup", async (mode, stage) => {
    const fixture = parentFixture(mode);
    try {
        await expect(fixture.run()).rejects.toThrow(stage);
        expect(fixture.clock()).toBe(deadlineAt);
        expect(fixture.dispatches).toEqual(["build-failure"]);
        expect(fixture.records).toEqual([]);
        expect(fixture.deletes).toEqual([]);
        expect(existsSync(fixture.filename)).toBe(false);
        expect(readdirSync(fixture.directory)).toEqual([]);
        expect(fixture.requests.every(request => request.at < deadlineAt)).toBe(true);
        const jobsReads = fixture.requests.filter(request => request.path.endsWith("/jobs?per_page=100"));
        expect(jobsReads.length).toBeGreaterThan(1);
        expect(jobsReads.length).toBeLessThanOrEqual(
            Math.ceil(deadlineAt / observationBudget.runCompletion.nativeJobIntervalMilliseconds) + 1,
        );
    } finally {
        fixture.cleanup();
    }
});

test.each([
    ["wrong-attempt", /does not match selected run\/attempt\/head/],
    ["unexpected-success", /workflow concluded success, expected failure/],
    ["late-response", /observation deadline exhausted/],
] as const)("delayed %s evidence remains fatal without a verified record or deletion", async (mode, message) => {
    const fixture = parentFixture(mode);
    try {
        await expect(fixture.run()).rejects.toThrow(message);
        expect(fixture.clock()).toBeGreaterThanOrEqual(terminalAt);
        expect(fixture.dispatches).toEqual(["build-failure"]);
        expect(fixture.records).toEqual([]);
        expect(fixture.deletes).toEqual([]);
        expect(existsSync(fixture.filename)).toBe(false);
        expect(fixture.requests.every(request => request.at < deadlineAt)).toBe(true);
    } finally {
        fixture.cleanup();
    }
});

test("a nonadvancing clock still has a request bound covering the whole shared window", async () => {
    const fixture = parentFixture("frozen");
    try {
        await expect(fixture.run()).rejects.toThrow(/completion request bound exhausted/);
        expect(fixture.clock()).toBe(0);
        const polls = fixture.requests.filter(request => /\/attempts\/1$/.test(request.path));
        expect(polls).toHaveLength(Math.ceil(deadlineAt / observationBudget.runCompletion.intervalMilliseconds));
        expect(fixture.dispatches).toEqual(["build-failure"]);
        expect(fixture.records).toEqual([]);
        expect(fixture.deletes).toEqual([]);
        expect(existsSync(fixture.filename)).toBe(false);
    } finally {
        fixture.cleanup();
    }
});

test.each([deadlineAt, deadlineAt + 1])(
    "final jobs returned at %d cannot publish expired evidence or delete the child",
    async returnedAt => {
        const fixture = parentFixture("valid", { scenarioIndex: 0, returnedAt });
        try {
            const result = fixture.run();
            await result.catch(() => undefined);
            expect(fixture.clock()).toBe(returnedAt);
            expect(fixture.dispatches).toEqual(["build-failure"]);
            expect(fixture.records).toEqual([]);
            expect(fixture.deletes).toEqual([]);
            expect(existsSync(fixture.filename)).toBe(false);
            expect(readdirSync(fixture.directory)).toEqual([]);
            expect(fixture.requests.every(request => request.at < deadlineAt)).toBe(true);
            await expect(result).rejects.toThrow(
                /build-failure: observation deadline exhausted: .*dispatched run 700 attempt 1; last proven stage=started-without-terminal/,
            );
        } finally {
            fixture.cleanup();
        }
    },
);

test("a late final jobs payload retains only the earlier verified sibling", async () => {
    const fixture = parentFixture("valid", { scenarioIndex: 1, returnedAt: deadlineAt });
    try {
        const result = fixture.run();
        await result.catch(() => undefined);
        expect(fixture.dispatches).toEqual(["build-failure", "native-smoke-failure"]);
        expect(fixture.deletes).toEqual([700]);
        expect(fixture.records).toEqual([{ scenario: "build-failure", runId: 700, at: terminalAt }]);
        const saved = JSON.parse(readFileSync(fixture.filename, "utf8"));
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
            scenario: "build-failure",
            runId: 700,
            runAttempt: 1,
            sourceSha,
            headSha: "d".repeat(40),
        });
        expect(readdirSync(fixture.directory)).toEqual(["evidence.json"]);
        await expect(result).rejects.toThrow(
            /native-smoke-failure: observation deadline exhausted: .*dispatched run 701 attempt 1; last proven stage=evidence-unavailable/,
        );
    } finally {
        fixture.cleanup();
    }
});

test("final native jobs just inside the original deadline still verify and clean up normally", async () => {
    const fixture = parentFixture("valid", { scenarioIndex: 0, returnedAt: deadlineAt - 1 });
    try {
        await fixture.run();
        expect(fixture.clock()).toBe(deadlineAt - 1);
        expect(fixture.dispatches).toEqual(scenarios);
        expect(fixture.deletes).toEqual([700, 701, 702]);
        expect(fixture.records.map(record => record.scenario)).toEqual(scenarios);
        expect(fixture.records.every(record => record.at === deadlineAt - 1)).toBe(true);
        expect(JSON.parse(readFileSync(fixture.filename, "utf8"))).toHaveLength(3);
    } finally {
        fixture.cleanup();
    }
});
