import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const scenarios = ["build-failure", "native-smoke-failure", "offline-smoke-failure"];
// This established manual-only workflow gives expected negative controls a
// diagnostic identity distinct from the ordinary Docker Build check.
const diagnosticWorkflow = "firefox-selection-diagnostic.yml";
const requiredStepNames = [
    "Checkout repository",
    "Set up Docker Buildx",
    "Build server debug image",
    "Export server debug image cache",
    "Report incomplete server debug image cache export",
    "Verify native modules load in the built image",
    "Verify both SQLite bindings and SQL engines in the debug image",
    "Verify controlled server debug-image outcome",
    "Upload server debug-image control evidence",
];

export const observationBudget = {
    parentTimeoutMilliseconds: 15 * 60_000,
    scenarioCount: scenarios.length,
    runDiscovery: { intervalMilliseconds: 10_000 },
    runCompletion: { intervalMilliseconds: 2_000, nativeJobIntervalMilliseconds: 10_000 },
    jobEvidence: { attempts: 10, intervalMilliseconds: 2_000 },
    // Time left for final diagnostics, evidence recording/upload, deletion,
    // and cleanup after the enforced observation deadline is exhausted.
    requiredReserveMilliseconds: 3 * 60_000,
};

function observationDeadlineError(scenario, detail) {
    return new Error(`${scenario}: observation deadline exhausted: ${detail}`);
}

async function waitWithinDeadline(wait, milliseconds, deadlineAt, now, scenario, detail) {
    if (now() + milliseconds > deadlineAt) throw observationDeadlineError(scenario, detail);
    await wait(milliseconds);
}

export function findMatchingRun(runs, { verificationToken, diagnosticRef, dispatchedAfter }) {
    const title = `Docker Build gate ${verificationToken}`;
    const matching = runs.filter((run) =>
        run.display_title === title
        && run.head_branch === diagnosticRef
        && run.event === "workflow_dispatch"
        && run.path?.split("@")[0] === `.github/workflows/${diagnosticWorkflow}`
        && Date.parse(run.created_at) >= dispatchedAfter
    );
    if (matching.length > 1) throw new Error("Ambiguous native diagnostic dispatch identity");
    return matching[0];
}

function sourceVerificationStep(sourceSha) {
    if (!/^[0-9a-f]{40}$/.test(sourceSha ?? "")) {
        throw new Error("Docker negative control requires a full immutable source SHA");
    }
    return `Verify immutable source revision ${sourceSha}`;
}

function validateRun(scenario, run) {
    if (
        !Number.isSafeInteger(run.id) || run.id <= 0
        || !Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0
        || typeof run.head_sha !== "string" || !run.head_sha
        || run.status !== "completed"
    ) {
        throw new Error(`${scenario}: invalid completed run identity or status`);
    }
}

function validateJobListing(scenario, run, response) {
    if (
        !Array.isArray(response?.jobs) || !Number.isSafeInteger(response.total_count)
        || response.total_count !== response.jobs.length || response.total_count > 100
    ) {
        throw new Error(`${scenario}: invalid or inconclusive exact-attempt jobs listing`);
    }
    const ids = new Set();
    for (const job of response.jobs) {
        if (
            !job || typeof job.name !== "string" || !Number.isSafeInteger(job.id) || job.id <= 0
            || ids.has(job.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt
            || job.head_sha !== run.head_sha
        ) {
            throw new Error(`${scenario}: invalid, duplicate, or mismatching exact-attempt job evidence`);
        }
        ids.add(job.id);
    }
}

export function verifyNegativeGateEvidence(scenario, run, jobs, sourceSha) {
    validateRun(scenario, run);
    validateJobListing(scenario, run, { jobs, total_count: jobs.length });
    if (run.conclusion !== "failure") {
        throw new Error(`${scenario}: workflow concluded ${run.conclusion}, expected failure`);
    }
    const expectedName = `Build server debug image (${scenario})`;
    // Reusable-workflow jobs are prefixed with their caller job name by the
    // Actions API. Match the native job's stable suffix, not display text from
    // the diagnostic wrapper.
    const matchingJobs = jobs.filter((job) => job.name === expectedName || job.name.endsWith(` / ${expectedName}`));
    if (matchingJobs.length !== 1) {
        throw new Error(`${scenario}: expected one native debug job, found ${matchingJobs.length}`);
    }
    const job = matchingJobs[0];
    if (job.status !== "completed") throw new Error(`${scenario}: native debug job is not completed`);
    if (job.conclusion !== "failure") {
        throw new Error(`${scenario}: native debug job concluded ${job.conclusion}, expected failure`);
    }
    const step = (name) => {
        const matches = job.steps.filter((candidate) => candidate.name === name);
        if (matches.length !== 1) throw new Error(`${scenario}: expected one ${name} step, found ${matches.length}`);
        return matches[0].conclusion;
    };
    const expectStep = (name, conclusion) => {
        const actual = step(name);
        if (actual !== conclusion) throw new Error(`${scenario}: ${name} concluded ${actual}, expected ${conclusion}`);
    };

    expectStep("Checkout repository", "success");
    expectStep(sourceVerificationStep(sourceSha), "success");
    expectStep("Set up Docker Buildx", "success");
    expectStep("Verify controlled server debug-image outcome", "success");
    expectStep("Upload server debug-image control evidence", "success");

    if (scenario === "build-failure") {
        expectStep("Build server debug image", "failure");
        expectStep("Export server debug image cache", "skipped");
        expectStep("Report incomplete server debug image cache export", "skipped");
        expectStep("Verify native modules load in the built image", "skipped");
        expectStep("Verify both SQLite bindings and SQL engines in the debug image", "skipped");
        return;
    }

    expectStep("Build server debug image", "success");
    const cacheConclusion = step("Export server debug image cache");
    const diagnosticConclusion = step("Report incomplete server debug image cache export");
    // The Jobs API reports a step guarded by `continue-on-error` as successful
    // even when its expression-level outcome was a failure.  The following
    // diagnostic is conditioned on that raw outcome, so its successful
    // execution is the authoritative signal for a tolerated export failure.
    const validCacheState = cacheConclusion === "success"
        && (diagnosticConclusion === "skipped" || diagnosticConclusion === "success");
    if (!validCacheState) {
        throw new Error(
            `${scenario}: cache ${cacheConclusion} and diagnostic ${diagnosticConclusion} are inconsistent`,
        );
    }
    expectStep(
        "Verify native modules load in the built image",
        scenario === "native-smoke-failure" ? "failure" : "success",
    );
    expectStep(
        "Verify both SQLite bindings and SQL engines in the debug image",
        scenario === "offline-smoke-failure" ? "failure" : "success",
    );
}

export function negativeGateEvidenceRecord(scenario, run, jobs, sourceSha) {
    const expectedName = `Build server debug image (${scenario})`;
    const job = jobs.find((candidate) =>
        candidate.name === expectedName || candidate.name.endsWith(` / ${expectedName}`)
    );
    return {
        scenario,
        runId: run.id,
        runAttempt: run.run_attempt,
        headSha: run.head_sha,
        sourceSha,
        workflowConclusion: run.conclusion,
        job: {
            id: job.id,
            name: job.name,
            conclusion: job.conclusion,
            steps: Object.fromEntries(job.steps.map((step) => [step.name, step.conclusion])),
        },
    };
}

function pendingEvidenceReason(scenario, jobs, sourceSha) {
    const expectedName = `Build server debug image (${scenario})`;
    const matchingJobs = jobs.filter((job) => job.name === expectedName || job.name.endsWith(` / ${expectedName}`));
    if (matchingJobs.length === 0) return "matching native debug job is missing";
    if (matchingJobs.length > 1) return undefined;
    const job = matchingJobs[0];
    if (["queued", "waiting", "pending", "requested", "in_progress"].includes(job.status)) {
        return `native debug job ${job.id} is nonterminal (${job.status})`;
    }
    if (job.status !== "completed") throw new Error(`${scenario}: invalid native debug job status ${job.status}`);
    if (!job.conclusion) return `native debug job ${job.id ?? job.name} is nonterminal`;
    for (const name of [...requiredStepNames, sourceVerificationStep(sourceSha)]) {
        const matches = job.steps?.filter((step) => step.name === name) ?? [];
        if (matches.length === 0) return `required step ${name} is missing`;
        if (matches.length === 1 && !matches[0].conclusion) return `required step ${name} is nonterminal`;
    }
    return undefined;
}

export async function observeVerifyRecordAndDelete(
    github,
    repository,
    scenario,
    completed,
    {
        record,
        sourceSha,
        lastProvenStage = "evidence-unavailable (matching native debug job has not been observed)",
        wait = delay,
        attempts = observationBudget.jobEvidence.attempts,
        deadlineAt = Number.POSITIVE_INFINITY,
        now = Date.now,
    } = {},
) {
    // Snapshot the selected identity so later responses cannot change the target.
    completed = { ...completed };
    validateRun(scenario, completed);
    let pending = "jobs evidence has not been fetched";
    const detail = () =>
        "terminal native job evidence is unresolved: dispatched run " + completed.id + " attempt "
        + completed.run_attempt
        + "; last proven stage=" + lastProvenStage + "; " + pending;
    const requireRemainingObservation = () => {
        if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
    };
    for (let attempt = 0; attempt < attempts; attempt++) {
        let response;
        try {
            response = await github(
                `/repos/${repository}/actions/runs/${completed.id}/attempts/${completed.run_attempt}/jobs?per_page=100`,
            );
        } catch (error) {
            if (now() >= deadlineAt) {
                throw observationDeadlineError(scenario, detail());
            }
            throw error;
        }
        // A successful request can return after its observation window closed.
        // Do not learn a new stage or accept evidence from that late response.
        requireRemainingObservation();
        validateJobListing(scenario, completed, response);
        const jobs = response.jobs;
        const reason = pendingEvidenceReason(scenario, jobs, sourceSha);
        if (!reason) {
            // Terminal-but-invalid evidence is deliberately not retried: it is
            // authoritative and must remain available for investigation.
            verifyNegativeGateEvidence(scenario, completed, jobs, sourceSha);
            const evidence = negativeGateEvidenceRecord(scenario, completed, jobs, sourceSha);
            requireRemainingObservation();
            await record(evidence);
            await github(`/repos/${repository}/actions/runs/${completed.id}`, { method: "DELETE" });
            requireRemainingObservation();
            return evidence;
        }
        lastProvenStage = observedCompletionStage(scenario, completed, response, lastProvenStage);
        pending = reason;
        if (attempt + 1 < attempts) {
            await waitWithinDeadline(
                wait,
                observationBudget.jobEvidence.intervalMilliseconds,
                deadlineAt,
                now,
                scenario,
                detail(),
            );
        }
    }
    throw new Error(`${scenario}: timed out waiting for terminal native job evidence: ${pending}`);
}

export function createEvidenceRecorder(filename = "job_logs/server-debug-image-negative-gates.json") {
    const evidence = [];
    return (record) => {
        const next = [...evidence, record];
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        const temporary = `${filename}.${randomUUID()}.tmp`;
        try {
            fs.writeFileSync(temporary, `${JSON.stringify(next, undefined, 2)}\n`, { flag: "wx" });
            fs.renameSync(temporary, filename);
            evidence.push(record);
        } finally {
            fs.rmSync(temporary, { force: true });
        }
    };
}

async function main() {
    const repository = required("REPOSITORY");
    const diagnosticRef = required("DIAGNOSTIC_REF");
    const headSha = required("HEAD_SHA");
    const parentRunId = required("PARENT_RUN_ID");
    const parentRunAttempt = required("PARENT_RUN_ATTEMPT");
    const token = required("GH_TOKEN");
    const headers = {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
    };
    const record = createEvidenceRecorder();
    // The workflow establishes this absolute deadline before checkout. Never
    // reset it here: checkout and every subsequent operation must consume the
    // same parent-job wall-clock budget.
    const deadlineAt = requiredPositiveInteger("NEGATIVE_GATE_OBSERVATION_DEADLINE_MS");

    const github = async (path, init = {}) => {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) throw new Error("GitHub API observation deadline exhausted");
        const response = await fetch(`https://api.github.com${path}`, {
            ...init,
            redirect: "error",
            headers,
            signal: AbortSignal.timeout(remaining),
        });
        if (response.status === 204) return undefined;
        if (!response.ok) throw new Error(`GitHub API ${response.status}: ${await response.text()}`);
        // The signal stays active while the response body is consumed, so body
        // latency is charged to the same enforced wall-clock deadline.
        return response.json();
    };

    await runNegativeGateScenarios({
        github,
        repository,
        diagnosticRef,
        headSha,
        parentRunId,
        parentRunAttempt,
        record,
        deadlineAt,
    });
}

export async function runNegativeGateScenarios({
    github,
    repository,
    diagnosticRef,
    headSha,
    parentRunId,
    parentRunAttempt,
    record,
    deadlineAt,
    wait = delay,
    now = Date.now,
}) {
    sourceVerificationStep(headSha);
    if (!diagnosticRef) throw new Error("Missing trusted diagnostic workflow ref");
    // This local budget cannot reserve GitHub quota against other consumers.
    let remainingCalls = 3_000;
    for (const [index, scenario] of scenarios.entries()) {
        const laterReserve = (scenarios.length - index - 1) * 1_000;
        let scenarioCalls = 0;
        const bounded = (limit) => {
            let calls = 0;
            return async (path, init) => {
                if (now() >= deadlineAt) throw observationDeadlineError(scenario, "API request unavailable");
                if (calls >= limit || scenarioCalls >= 1_000 || remainingCalls <= laterReserve) {
                    throw new Error(`${scenario}: verifier request budget exhausted`);
                }
                calls++;
                scenarioCalls++;
                remainingCalls--;
                return github(path, init);
            };
        };
        const dispatch = bounded(1);
        const discovery = bounded(216);
        const completionRun = bounded(360);
        const completionJobs = bounded(360);
        const terminalJobs = bounded(10);
        const deletion = bounded(1);
        const verificationToken = `${parentRunId}-${parentRunAttempt}-${scenario}-${randomUUID()}`;
        const dispatchedAfter = now() - 1_000;
        try {
            await dispatch(`/repos/${repository}/actions/workflows/${diagnosticWorkflow}/dispatches`, {
                method: "POST",
                body: JSON.stringify({
                    // Dispatch on the trusted workflow branch. Its native check
                    // attribution cannot follow an advancing PR source branch.
                    ref: diagnosticRef,
                    inputs: {
                        diagnostic: "server-debug-image-gate",
                        revision: headSha,
                        "debug-source-sha": headSha,
                        "debug-verification-scenario": scenario,
                        "verification-token": verificationToken,
                    },
                }),
            });

            const run = await waitForRun(discovery, repository, diagnosticRef, {
                verificationToken,
                diagnosticRef,
                dispatchedAfter,
            }, { deadlineAt, wait, now, scenario });
            const { run: completed, lastProvenStage } = await waitForCompletion(completionRun, completionJobs,
                repository, run, scenario, {
                deadlineAt,
                wait,
                now,
            });
            await observeVerifyRecordAndDelete(
                (path, init) => init?.method === "DELETE" ? deletion(path, init) : terminalJobs(path, init),
                repository,
                scenario,
                completed,
                {
                    // Preserve the verified native conclusions in the parent artifact,
                    // then remove the deliberately red diagnostic run. A successful
                    // negative control must not masquerade as a current CI failure.
                    record,
                    sourceSha: headSha,
                    lastProvenStage,
                    deadlineAt,
                    wait,
                    now,
                },
            );
            console.log(`${scenario}: observed intended blocking failure in diagnostic run ${run.id}`);
        } catch (error) {
            if (now() >= deadlineAt && !String(error.message).startsWith(`${scenario}:`)) {
                throw observationDeadlineError(scenario, error.message);
            }
            throw error;
        }
    }
}

// Cover the shared observation window even when GitHub delays indexing a
// dispatch, while keeping requests bounded if the clock stops advancing.
function observationPollLimit(intervalMilliseconds) {
    return Math.ceil(
        (observationBudget.parentTimeoutMilliseconds - observationBudget.requiredReserveMilliseconds)
            / intervalMilliseconds,
    );
}

async function waitForRun(github, repository, diagnosticRef, match, { deadlineAt, wait, now, scenario }) {
    const { intervalMilliseconds } = observationBudget.runDiscovery;
    const maxPolls = observationPollLimit(intervalMilliseconds);
    let lastIncomplete;
    const detail = () =>
        `dispatched run ${match.verificationToken} was not discovered`
        + (lastIncomplete ? `; last discovery observation inconclusive: incomplete listing (${lastIncomplete})` : "");
    const query = new URLSearchParams({
        event: "workflow_dispatch",
        branch: diagnosticRef,
        created: `>=${new Date(match.dispatchedAfter).toISOString()}`,
        per_page: "100",
    });
    for (let poll = 0; poll < maxPolls && now() < deadlineAt; poll++) {
        const runs = [];
        const ids = new Set();
        let total;
        let incomplete;
        for (let page = 1; page <= 3; page++) {
            let response;
            try {
                response = await github(
                    `/repos/${repository}/actions/workflows/${diagnosticWorkflow}/runs?${query}&page=${page}`,
                );
            } catch (error) {
                if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
                throw new Error(`${scenario}: discovery unavailable: ${error.message}`);
            }
            if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
            // The filtered listing's total_count is authoritative. Require
            // consistent counts and complete, nonoverlapping pages.
            if (
                !Number.isSafeInteger(response?.total_count) || response.total_count < 0
                || !Array.isArray(response.workflow_runs)
            ) {
                throw new Error(`${scenario}: discovery inconclusive: malformed listing`);
            }
            if (total !== undefined && total !== response.total_count) {
                incomplete = `total_count changed from ${total} to ${response.total_count} on page ${page}`;
                break;
            }
            const expected = Math.min(100, response.total_count - runs.length);
            if (response.workflow_runs.length !== expected) {
                incomplete = `page ${page} returned ${response.workflow_runs.length} rows, expected ${expected}`;
                break;
            }
            total = response.total_count;
            for (const run of response.workflow_runs) {
                if (
                    !run || !Number.isSafeInteger(run.id) || run.id <= 0 || ids.has(run.id)
                    || typeof run.display_title !== "string" || typeof run.head_branch !== "string"
                    || typeof run.event !== "string" || typeof run.path !== "string"
                    || !Number.isFinite(Date.parse(run.created_at))
                ) {
                    throw new Error(`${scenario}: discovery inconclusive: malformed or duplicate listing record`);
                }
                if (Date.parse(run.created_at) < match.dispatchedAfter) {
                    throw new Error(`${scenario}: discovery inconclusive: stale listing record`);
                }
                ids.add(run.id);
                runs.push(run);
            }
            if (runs.length === total) break;
        }
        lastIncomplete = incomplete;
        // Discard the whole snapshot and restart at page one on the next poll.
        if (!incomplete) {
            if (runs.length !== total) {
                throw new Error(`${scenario}: discovery inconclusive: listing exceeds three pages`);
            }
            const run = findMatchingRun(runs, match);
            if (run) return run;
        }
        await waitWithinDeadline(
            wait,
            Math.min(intervalMilliseconds, deadlineAt - now()),
            deadlineAt,
            now,
            scenario,
            detail(),
        );
    }
    if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
    throw new Error(`${scenario}: discovery request bound exhausted after ${maxPolls} polls: ${detail()}`);
}

function observedCompletionStage(scenario, run, response, previous) {
    validateJobListing(scenario, run, response);
    const expectedName = "Build server debug image (" + scenario + ")";
    const matching = response.jobs.filter((job) =>
        job.name === expectedName || job.name.endsWith(" / " + expectedName)
    );
    if (matching.length > 1) throw new Error(scenario + ": ambiguous native debug job while observing completion");
    if (!matching.length) return previous;
    const job = matching[0];
    if (["queued", "waiting", "pending", "requested"].includes(job.status)) {
        return "queued (native debug job " + job.id + " is " + job.status + ")";
    }
    if (job.status === "completed" && job.conclusion && job.conclusion !== "failure") {
        throw new Error(scenario + ": native debug job concluded " + job.conclusion + ", expected failure");
    }
    // Queued native jobs can already carry started_at. Only native job status
    // or executed steps establish progress; workflow status and timestamps do not.
    const started = job.status === "in_progress"
        || job.steps?.some((step) =>
            ["in_progress", "completed"].includes(step.status) && step.conclusion !== "skipped"
        );
    return started
        ? "started-without-terminal (native debug job " + job.id + " started; terminal evidence is unresolved)"
        : previous;
}

async function waitForCompletion(github, jobsGithub, repository, selected, scenario, { deadlineAt, wait, now }) {
    const { id, run_attempt, head_sha } = selected;
    validateRun(scenario, { ...selected, status: "completed" });
    let stage = "evidence-unavailable (matching native debug job has not been observed)";
    let nextJobObservationAt = now();
    let lastRunStatus = selected.status;
    const detail = () =>
        "terminal workflow-run evidence is unresolved: dispatched run " + id + " attempt " + run_attempt
        + "; last proven stage=" + stage;
    const maxPolls = observationPollLimit(observationBudget.runCompletion.intervalMilliseconds);
    for (let poll = 0; poll < maxPolls && now() < deadlineAt; poll++) {
        try {
            const run = await github("/repos/" + repository + "/actions/runs/" + id + "/attempts/" + run_attempt);
            if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
            if (!run || run.id !== id || run.run_attempt !== run_attempt || run.head_sha !== head_sha) {
                throw new Error(scenario + ": completed run does not match selected run/attempt/head");
            }
            if (run.status === "completed") return { run, lastProvenStage: stage };
            if (!["queued", "waiting", "pending", "requested", "in_progress"].includes(run.status)) {
                throw new Error(`${scenario}: malformed exact-attempt run status`);
            }
            if (
                now() >= nextJobObservationAt || run.status !== lastRunStatus
                || deadlineAt - now() <= observationBudget.runCompletion.intervalMilliseconds
            ) {
                const response = await jobsGithub(
                    "/repos/" + repository + "/actions/runs/" + id + "/attempts/" + run_attempt
                        + "/jobs?per_page=100",
                );
                if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
                stage = observedCompletionStage(scenario, run, response, stage);
                nextJobObservationAt = now() + observationBudget.runCompletion.nativeJobIntervalMilliseconds;
            }
            lastRunStatus = run.status;
        } catch (error) {
            if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
            throw error;
        }
        await waitWithinDeadline(
            wait,
            Math.min(observationBudget.runCompletion.intervalMilliseconds, deadlineAt - now()),
            deadlineAt,
            now,
            scenario,
            detail(),
        );
    }
    if (now() >= deadlineAt) throw observationDeadlineError(scenario, detail());
    throw new Error(scenario + ": completion request bound exhausted after " + maxPolls + " polls: " + detail());
}

function required(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
}

function requiredPositiveInteger(name) {
    const value = required(name);
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Invalid ${name}`);
    return number;
}

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
