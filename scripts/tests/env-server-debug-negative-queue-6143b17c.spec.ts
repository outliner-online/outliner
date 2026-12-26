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
    | "frozen-discovery"
    | "quota"
    | "ambiguous"
    | "later-page"
    | "over-cap"
    | "malformed"
    | "incomplete"
    | "recover-incomplete"
    | "recover-inconsistent"
    | "recover-overlap"
    | "recover-invalid-json"
    | "unavailable-page"
    | "stale"
    | "late-discovery"
    | "rate-limit"
    | "terminal-rate-limit"
    | "terminal-exhaustion"
    | "wrong-candidates"
    | "malformed-attempt"
    | "completion-exhaustion"
    | "incomplete-jobs"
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
    let completionReads = 0;
    let discoveryPages = 0;
    let terminalReads = 0;
    const dispatches: string[] = [];
    const deletes: number[] = [];
    const requests: { path: string; method: string; at: number; }[] = [];
    const records: { scenario: string; runId: number; at: number; }[] = [];
    const github = async (path: string, init?: { method?: string; body?: string; }) => {
        expect(clock).toBeLessThan(deadlineAt);
        requests.push({ path, method: init?.method ?? "GET", at: clock });
        expect(requests.length).toBeLessThanOrEqual(3_000);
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
            completionReads = 0;
            discoveryPages = 0;
            terminalReads = 0;
            return;
        }
        const { run, job } = nativeEvidence(scenarios[selected], selected);
        const terminal = (mode === "quota" && completionReads >= 360) || selected > 0
            || (["valid", "slow-discovery", "missing-dispatch", "wrong-attempt", "unexpected-success", "late-response",
                "ambiguous", "later-page", "over-cap", "malformed", "unavailable-page", "stale", "late-discovery",
                "rate-limit", "terminal-rate-limit", "terminal-exhaustion", "wrong-candidates", "malformed-attempt",
                "incomplete-jobs", "incomplete", "recover-incomplete", "recover-inconsistent", "recover-overlap",
                "recover-invalid-json"]
                .includes(mode)
                && clock >= terminalAt);
        const pendingRun = {
            ...run,
            status: (["quota", "completion-exhaustion"].includes(mode) && completionReads % 2 === 0)
                    || mode === "workflow-queued"
                    || (mode === "started-then-unavailable" && clock >= 250_000)
                ? "queued"
                : "in_progress",
            conclusion: null,
            run_started_at: new Date(createdAt).toISOString(),
        };
        if (path.includes("/runs?")) {
            const url = new URL(path, "https://api.github.com");
            expect(url.pathname).toBe("/repos/owner/repo/actions/workflows/firefox-selection-diagnostic.yml/runs");
            expect(url.searchParams.get("event")).toBe("workflow_dispatch");
            expect(url.searchParams.get("branch")).toBe("main");
            expect(url.searchParams.get("created")).toBe(">=" + new Date(createdAt - 1000).toISOString());
            expect(url.searchParams.get("per_page")).toBe("100");
            const page = Number(url.searchParams.get("page"));
            expect(page).toBeGreaterThanOrEqual(1);
            expect(page).toBeLessThanOrEqual(3);
            const matching = {
                ...pendingRun,
                display_title: "Docker Build gate " + verificationToken,
                created_at: new Date(createdAt).toISOString(),
            };
            discoveryPages++;
            if ((mode === "frozen-discovery" || mode === "quota") && selected === 0) {
                const records = Array.from({ length: page === 3 ? 1 : 100 }, (_, index) => ({
                    ...matching,
                    id: 1000 + (page - 1) * 100 + index,
                    display_title: "foreign diagnostic",
                }));
                if (mode === "quota" && discoveryPages === 216) records[0] = matching;
                return { total_count: 201, workflow_runs: records };
            }
            if (selected === 1) {
                if (mode === "late-discovery") clock = deadlineAt;
                if (mode === "wrong-candidates") {
                    return {
                        total_count: 3,
                        workflow_runs: [
                            { ...matching, id: 500, display_title: "Docker Build gate foreign-token" },
                            { ...matching, id: 501, path: ".github/workflows/untrusted.yml" },
                            { ...matching, id: 502, head_branch: "foreign" },
                        ],
                    };
                }
                if (mode === "incomplete" || (mode === "recover-incomplete" && discoveryPages === 1)) {
                    return { total_count: 101, workflow_runs: [matching] };
                }
                if (mode === "recover-invalid-json" && discoveryPages === 1) throw new SyntaxError("Invalid JSON");
                if ((mode === "recover-inconsistent" || mode === "recover-overlap") && discoveryPages <= 2) {
                    const foreign = Array.from({ length: 100 }, (_, index) => ({
                        ...matching,
                        id: page === 2 && mode === "recover-overlap" && index === 0 ? 1001 : page * 1000 + index,
                        display_title: "foreign diagnostic",
                    }));
                    if (page === 1) foreign[0] = { ...matching, id: 999 };
                    return {
                        total_count: page === 2 && mode === "recover-inconsistent" ? 202 : 201,
                        workflow_runs: foreign,
                    };
                }
                if (mode === "malformed") return { workflow_runs: [matching] };
                if (mode === "stale") {
                    return {
                        total_count: 1,
                        workflow_runs: [{
                            ...matching,
                            created_at: new Date(createdAt - 2000).toISOString(),
                        }],
                    };
                }
                if (["ambiguous", "later-page", "over-cap", "unavailable-page"].includes(mode)) {
                    if (page === 2 && mode === "unavailable-page") throw new Error("GitHub API 503");
                    const total_count = mode === "over-cap" ? 301 : 101;
                    const wrong = Array.from({ length: 100 }, (_, index) => ({
                        ...matching,
                        id: 1000 + (page - 1) * 100 + index,
                        display_title: "generic foreign diagnostic",
                    }));
                    if (page === 1 && mode === "ambiguous") wrong[0] = matching;
                    return {
                        total_count,
                        workflow_runs: page === 2 && total_count === 101
                            ? [{ ...matching, id: mode === "ambiguous" ? 999 : matching.id }]
                            : wrong,
                    };
                }
            }
            if (
                mode === "frozen-discovery"
                || (selected === 1
                    && (mode === "missing-dispatch" || (mode === "slow-discovery" && clock - createdAt < 40_000)))
            ) {
                return { total_count: 0, workflow_runs: [] };
            }
            return { total_count: 1, workflow_runs: [matching] };
        }
        const attemptPath = "/repos/owner/repo/actions/runs/" + run.id + "/attempts/1";
        if (path === attemptPath) {
            completionReads++;
            if (selected === 1 && mode === "rate-limit") throw new Error("GitHub API 429");
            if (selected === 1 && mode === "malformed-attempt") return { ...run, status: null };
            if (!terminal && !(mode === "quota" && completionReads === 360)) return pendingRun;
            if (mode === "late-response" && selected === 0) clock = deadlineAt + 1;
            return {
                ...run,
                run_attempt: mode === "wrong-attempt" && selected === 0 ? 2 : 1,
                conclusion: mode === "unexpected-success" && selected === 0 ? "success" : "failure",
            };
        }
        if (path === attemptPath + "/jobs?per_page=100") {
            if (selected === 1 && mode === "terminal-rate-limit") throw new Error("GitHub API 403 rate limit");
            if (selected === 1 && mode === "terminal-exhaustion") return { total_count: 0, jobs: [] };
            if (selected === 1 && mode === "incomplete-jobs") return { total_count: 2, jobs: [job] };
            if (terminal) {
                if (mode === "quota" && selected === 0 && ++terminalReads < 10) return { total_count: 0, jobs: [] };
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
                expect(milliseconds).toBeLessThanOrEqual(observationBudget.runDiscovery.intervalMilliseconds);
                if (!["frozen", "frozen-discovery", "quota", "completion-exhaustion"].includes(mode)) {
                    clock += milliseconds;
                }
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
        const discoveryTimes = fixture.requests.filter(request => request.path.includes("/runs?")).map(request =>
            request.at
        );
        expect(discoveryTimes).toEqual([0, terminalAt, terminalAt + 10_000, terminalAt + 20_000, terminalAt + 30_000,
            terminalAt + 40_000, terminalAt + 40_000]);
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

test.each(
    ["ambiguous", "over-cap", "unavailable-page", "malformed", "incomplete", "stale", "late-discovery", "rate-limit",
        "incomplete-jobs"] as const,
)(
    "rejects %s in the second control while retaining first-control evidence",
    async mode => {
        const fixture = parentFixture(mode);
        try {
            await expect(fixture.run()).rejects.toThrow(
                /[Dd]iscovery|was not discovered|429|inconclusive|Ambiguous/,
            );
            expect(fixture.dispatches).toEqual(scenarios.slice(0, 2));
            expect(fixture.records.map(record => record.runId)).toEqual([700]);
            expect(fixture.deletes).toEqual([700]);
            expect(JSON.parse(readFileSync(fixture.filename, "utf8"))).toHaveLength(1);
            const pages = fixture.requests.filter(request => request.path.includes("/runs?"));
            if (mode === "ambiguous" || mode === "unavailable-page") expect(pages).toHaveLength(3);
            if (mode === "late-discovery" || mode === "rate-limit" || mode === "incomplete-jobs") {
                expect(pages).toHaveLength(2);
            }
            if (["over-cap", "malformed", "incomplete", "stale"].includes(mode)) {
                expect(fixture.clock()).toBe(deadlineAt);
                expect(pages).toHaveLength(1 + (deadlineAt - terminalAt) / 10_000);
                expect(pages.every(request => request.path.endsWith("&page=1"))).toBe(true);
            }
            const secondAttempt = fixture.requests.filter(request => request.path.includes("/701/attempts/"));
            expect(secondAttempt).toHaveLength(mode === "rate-limit" ? 1 : mode === "incomplete-jobs" ? 2 : 0);
        } finally {
            fixture.cleanup();
        }
    },
);

test.each([
    ["recover-incomplete", [1, 1]],
    ["recover-invalid-json", [1, 1]],
    ["recover-inconsistent", [1, 2, 1]],
    ["recover-overlap", [1, 2, 1]],
] as const)("retries %s from page one before verifying and deleting the original dispatch", async (mode, pages) => {
    const fixture = parentFixture(mode);
    try {
        await fixture.run();
        expect(fixture.clock()).toBe(terminalAt + 10_000);
        expect(fixture.dispatches).toEqual(scenarios);
        expect(fixture.deletes).toEqual([700, 701, 702]);
        const secondDispatch = fixture.requests.findIndex(request => request.method === "DELETE") + 1;
        const secondControl = fixture.requests.slice(secondDispatch);
        const methodAndRoute = secondControl.map(({ method, path }) => {
            const page = new URL(path, "https://api.github.com").searchParams.get("page");
            return page ? `page ${page}` : `${method} ${path.split("/actions/")[1]}`;
        });
        expect(methodAndRoute).toEqual([
            "POST workflows/firefox-selection-diagnostic.yml/dispatches",
            ...pages.map(page => `page ${page}`),
            "GET runs/701/attempts/1",
            "GET runs/701/attempts/1/jobs?per_page=100",
            "DELETE runs/701",
            "POST workflows/firefox-selection-diagnostic.yml/dispatches",
            "page 1",
            "GET runs/702/attempts/1",
            "GET runs/702/attempts/1/jobs?per_page=100",
            "DELETE runs/702",
        ]);
        expect(JSON.parse(readFileSync(fixture.filename, "utf8"))).toEqual(scenarios.map((scenario, index) => {
            const { run, job } = nativeEvidence(scenario, index);
            return {
                scenario,
                runId: run.id,
                runAttempt: 1,
                headSha: run.head_sha,
                sourceSha,
                workflowConclusion: "failure",
                job: {
                    id: job.id,
                    name: job.name,
                    conclusion: "failure",
                    steps: Object.fromEntries(job.steps.map(step => [step.name, step.conclusion])),
                },
            };
        }));
    } finally {
        fixture.cleanup();
    }
});

test("accepts a unique later-page candidate and stops at the authoritative count", async () => {
    const fixture = parentFixture("later-page");
    try {
        await fixture.run();
        expect(fixture.dispatches).toEqual(scenarios);
        expect(fixture.records.map(record => record.runId)).toEqual([700, 701, 702]);
        expect(fixture.deletes).toEqual([700, 701, 702]);
        expect(fixture.requests.filter(request => request.path.includes("/runs?"))).toHaveLength(4);
    } finally {
        fixture.cleanup();
    }
});

test("nonadvancing discovery clock stops after 72 observations without redispatch", async () => {
    const fixture = parentFixture("frozen-discovery");
    try {
        await expect(fixture.run()).rejects.toThrow(/discovery request bound exhausted after 72/);
        expect(fixture.requests.filter(request => request.path.includes("/runs?"))).toHaveLength(216);
        expect(fixture.requests).toHaveLength(217);
        expect(fixture.dispatches).toEqual([scenarios[0]]);
        expect(fixture.records).toEqual([]);
        expect(fixture.deletes).toEqual([]);
    } finally {
        fixture.cleanup();
    }
});

test("completion on read 360 preserves later control allocations and sequential evidence", async () => {
    const fixture = parentFixture("quota");
    try {
        await fixture.run();
        expect(fixture.requests.filter(request => request.path.endsWith("/700/attempts/1"))).toHaveLength(360);
        expect(fixture.dispatches).toEqual(scenarios);
        expect(fixture.records.map(record => record.runId)).toEqual([700, 701, 702]);
        expect(fixture.deletes).toEqual([700, 701, 702]);
        expect(fixture.requests.length).toBeLessThanOrEqual(3_000);
        const dispatchIndices = fixture.requests.map((request, index) => request.method === "POST" ? index : -1)
            .filter(index => index >= 0);
        expect(dispatchIndices[1]).toBe(1 + 216 + 360 + 359 + 10 + 1);
        const first = fixture.requests.slice(0, dispatchIndices[1]);
        expect(first.filter(request => request.path.includes("/runs?"))).toHaveLength(216);
        expect(first.filter(request => request.path.endsWith("/jobs?per_page=100"))).toHaveLength(369);
        expect(dispatchIndices[2] - dispatchIndices[1]).toBeLessThanOrEqual(1_000);
    } finally {
        fixture.cleanup();
    }
});

test.each([
    ["terminal-rate-limit", /403 rate limit/],
    ["terminal-exhaustion", /timed out waiting for terminal native job evidence/],
    ["wrong-candidates", /was not discovered/],
    ["malformed-attempt", /malformed exact-attempt run status/],
] as const)("rejects %s without recording or deleting the second run", async (mode, message) => {
    const fixture = parentFixture(mode);
    try {
        await expect(fixture.run()).rejects.toThrow(message);
        expect(fixture.dispatches).toEqual(scenarios.slice(0, 2));
        expect(fixture.records.map(record => record.runId)).toEqual([700]);
        expect(fixture.deletes).toEqual([700]);
        expect(JSON.parse(readFileSync(fixture.filename, "utf8"))).toHaveLength(1);
        const secondJobs = fixture.requests.filter(request =>
            request.path.endsWith("/701/attempts/1/jobs?per_page=100")
        );
        if (mode === "terminal-rate-limit") expect(secondJobs).toHaveLength(1);
        if (mode === "terminal-exhaustion") expect(secondJobs).toHaveLength(10);
        if (mode === "wrong-candidates" || mode === "malformed-attempt") expect(secondJobs).toHaveLength(0);
        if (mode === "wrong-candidates") {
            expect(fixture.clock()).toBe(deadlineAt);
            expect(fixture.requests.filter(request => request.path.includes("/runs?")))
                .toHaveLength(1 + (deadlineAt - terminalAt) / 10_000);
            expect(fixture.requests.filter(request => request.path.includes("/701/attempts/"))).toEqual([]);
        }
    } finally {
        fixture.cleanup();
    }
});

test("completion exhaustion stops at 360 exact-attempt reads and 360 completion jobs reads", async () => {
    const fixture = parentFixture("completion-exhaustion");
    try {
        await expect(fixture.run()).rejects.toThrow(/completion request bound exhausted/);
        expect(fixture.requests.filter(request => request.path.endsWith("/700/attempts/1"))).toHaveLength(360);
        expect(fixture.requests.filter(request => request.path.endsWith("/700/attempts/1/jobs?per_page=100")))
            .toHaveLength(360);
        expect(fixture.dispatches).toEqual([scenarios[0]]);
        expect(fixture.records).toEqual([]);
        expect(fixture.deletes).toEqual([]);
        expect(fixture.requests).toHaveLength(722);
    } finally {
        fixture.cleanup();
    }
});
