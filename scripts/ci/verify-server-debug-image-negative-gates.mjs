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
    runDiscovery: { attempts: 15, intervalMilliseconds: 2_000 },
    runCompletion: { attempts: 90, intervalMilliseconds: 2_000 },
    jobEvidence: { attempts: 10, intervalMilliseconds: 2_000 },
    // Time left for dispatches, verification, recording, artifact handling,
    // deletion, and API latency after all bounded polling is exhausted.
    requiredReserveMilliseconds: 3 * 60_000,
};

export function findMatchingRun(runs, { verificationToken, headSha, dispatchedAfter }) {
    const title = `Docker Build gate ${verificationToken}`;
    return runs.find((run) =>
        run.display_title === title
        && run.head_sha === headSha
        && Date.parse(run.created_at) >= dispatchedAfter
    );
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

export function verifyNegativeGateEvidence(scenario, run, jobs) {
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

export function negativeGateEvidenceRecord(scenario, run, jobs) {
    const expectedName = `Build server debug image (${scenario})`;
    const job = jobs.find((candidate) =>
        candidate.name === expectedName || candidate.name.endsWith(` / ${expectedName}`)
    );
    return {
        scenario,
        runId: run.id,
        runAttempt: run.run_attempt,
        headSha: run.head_sha,
        workflowConclusion: run.conclusion,
        job: {
            id: job.id,
            name: job.name,
            conclusion: job.conclusion,
            steps: Object.fromEntries(job.steps.map((step) => [step.name, step.conclusion])),
        },
    };
}

function pendingEvidenceReason(scenario, jobs) {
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
    for (const name of requiredStepNames) {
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
    { record, wait = delay, attempts = observationBudget.jobEvidence.attempts } = {},
) {
    // Snapshot the selected identity so later responses cannot change the target.
    completed = { ...completed };
    validateRun(scenario, completed);
    let pending = "jobs evidence has not been fetched";
    for (let attempt = 0; attempt < attempts; attempt++) {
        const response = await github(
            `/repos/${repository}/actions/runs/${completed.id}/attempts/${completed.run_attempt}/jobs?per_page=100`,
        );
        validateJobListing(scenario, completed, response);
        const jobs = response.jobs;
        const reason = pendingEvidenceReason(scenario, jobs);
        if (!reason) {
            // Terminal-but-invalid evidence is deliberately not retried: it is
            // authoritative and must remain available for investigation.
            verifyNegativeGateEvidence(scenario, completed, jobs);
            const evidence = negativeGateEvidenceRecord(scenario, completed, jobs);
            await record(evidence);
            await github(`/repos/${repository}/actions/runs/${completed.id}`, { method: "DELETE" });
            return evidence;
        }
        pending = reason;
        if (attempt + 1 < attempts) await wait(observationBudget.jobEvidence.intervalMilliseconds);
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
    const headRef = required("HEAD_REF");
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

    const github = async (path, init = {}) => {
        const response = await fetch(`https://api.github.com${path}`, { ...init, headers });
        if (response.status === 204) return undefined;
        if (!response.ok) throw new Error(`GitHub API ${response.status}: ${await response.text()}`);
        return response.json();
    };

    for (const scenario of scenarios) {
        const verificationToken = `${parentRunId}-${parentRunAttempt}-${scenario}-${randomUUID()}`;
        const dispatchedAfter = Date.now() - 1_000;
        await github(`/repos/${repository}/actions/workflows/${diagnosticWorkflow}/dispatches`, {
            method: "POST",
            body: JSON.stringify({
                ref: headRef,
                inputs: {
                    diagnostic: "server-debug-image-gate",
                    revision: headRef,
                    "debug-verification-scenario": scenario,
                    "verification-token": verificationToken,
                },
            }),
        });

        const run = await waitForRun(github, repository, headRef, {
            verificationToken,
            headSha,
            dispatchedAfter,
        });
        const completed = await waitForCompletion(github, repository, run, scenario);
        await observeVerifyRecordAndDelete(github, repository, scenario, completed, {
            // Preserve the verified native conclusions in the parent artifact,
            // then remove the deliberately red diagnostic run. A successful
            // negative control must not masquerade as a current CI failure.
            record,
        });
        console.log(`${scenario}: observed intended blocking failure in diagnostic run ${run.id}`);
    }
}

async function waitForRun(github, repository, headRef, match) {
    for (let attempt = 0; attempt < observationBudget.runDiscovery.attempts; attempt++) {
        const response = await github(
            `/repos/${repository}/actions/workflows/${diagnosticWorkflow}/runs?event=workflow_dispatch&branch=${
                encodeURIComponent(headRef)
            }&per_page=20`,
        );
        const run = findMatchingRun(response.workflow_runs, match);
        if (run) return run;
        await delay(observationBudget.runDiscovery.intervalMilliseconds);
    }
    throw new Error(`Timed out locating dispatched run ${match.verificationToken}`);
}

async function waitForCompletion(github, repository, selected, scenario) {
    const { id, run_attempt, head_sha } = selected;
    validateRun(scenario, { ...selected, status: "completed" });
    for (let attempt = 0; attempt < observationBudget.runCompletion.attempts; attempt++) {
        const run = await github(`/repos/${repository}/actions/runs/${id}/attempts/${run_attempt}`);
        if (!run || run.id !== id || run.run_attempt !== run_attempt || run.head_sha !== head_sha) {
            throw new Error(`${scenario}: completed run does not match selected run/attempt/head`);
        }
        if (run.status === "completed") return run;
        await delay(observationBudget.runCompletion.intervalMilliseconds);
    }
    throw new Error(`Timed out waiting for dispatched run ${id} attempt ${run_attempt}`);
}

function required(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
}

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
