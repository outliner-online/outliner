#!/usr/bin/env node
// Read-only native acceptance observer. It never dispatches or deletes a run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [parentId, parentAttempt, sourceA, newerB, branch, output] = process.argv.slice(2);
assert.match(parentId ?? "", /^[1-9]\d*$/);
assert.match(parentAttempt ?? "", /^[1-9]\d*$/);
for (const sha of [sourceA, newerB]) assert.match(sha ?? "", /^[a-f0-9]{40}$/);
assert.notEqual(sourceA, newerB);
assert.ok(branch && output, "Usage: observer parent-id parent-attempt A B branch output.json");
const repository = "outliner-online/outliner";
const prefix = `repos/${repository}`;
const deadline = Date.now() + 30 * 60_000;
let requests = 0;
const delay = () => new Promise(resolve => setTimeout(resolve, 2000));
const evidence = { status: "observing", parent: null, branchBefore: null, branchAfter: null, children: [] };

function save() {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(`${output}.tmp`, `${JSON.stringify(evidence, null, 2)}\n`);
    fs.renameSync(`${output}.tmp`, output);
}

function get(endpoint) {
    assert.ok(Date.now() < deadline && requests < 600, "Native observation budget exhausted");
    requests++;
    const result = spawnSync("gh", [
        "api",
        "--method",
        "GET",
        endpoint,
    ], {
        encoding: "utf8",
        timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
        maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(result.status, 0, `GitHub read failed (exit ${result.status}); no acceptance credit`);
    return JSON.parse(result.stdout);
}

async function checks(sha) {
    // New jobs can appear during pagination. Retry a whole read, never credit a
    // partial collection as proof that the newer commit has no diagnostic check.
    for (let attempt = 0; attempt < 3; attempt++) {
        const pages = [];
        const ids = new Set();
        let total;
        for (let page = 1; page <= 100; page++) {
            // Explicit pages also work with gh versions that predate --slurp.
            // Every page consumes the same request and wall-clock budgets.
            const response = get(`${prefix}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`);
            assert.ok(Array.isArray(response.check_runs));
            assert.ok(Number.isSafeInteger(response.total_count) && response.total_count >= 0);
            pages.push(response);
            total ??= response.total_count;
            if (response.total_count !== total) break;
            let duplicate = false;
            for (const check of response.check_runs) {
                assert.ok(Number.isSafeInteger(check.id) && check.id > 0);
                assert.equal(check.head_sha, sha);
                if (ids.has(check.id)) duplicate = true;
                ids.add(check.id);
            }
            if (duplicate || ids.size > total) break;
            if (ids.size === total) return { observedAt: new Date().toISOString(), pages };
            if (response.check_runs.length === 0) break;
        }
        await delay();
    }
    throw new Error("Commit check collection changed or was incomplete; no acceptance credit");
}

try {
    const parent = get(`${prefix}/actions/runs/${parentId}/attempts/${parentAttempt}`);
    assert.equal(parent.id, Number(parentId));
    assert.equal(parent.run_attempt, Number(parentAttempt));
    assert.equal(parent.head_sha, sourceA);
    assert.equal(parent.head_branch, branch);
    assert.equal(parent.event, "workflow_dispatch");
    assert.ok([
        ".github/workflows/ci.yml",
        ".github/workflows/ci-infrastructure.yml",
    ].includes(parent.path.split("@")[0]), "Expected an existing production Docker-suite parent workflow");
    evidence.parent = { observedAt: new Date().toISOString(), response: parent };
    const refEndpoint = `${prefix}/git/ref/heads/${branch}`;
    evidence.branchBefore = { observedAt: new Date().toISOString(), response: get(refEndpoint) };
    assert.equal(evidence.branchBefore.response.object.sha, sourceA);
    save();
    console.log(
        `READY: native parent ${parentId}/${parentAttempt} captured A=${sourceA}; advance ${branch} to B=${newerB}.`,
    );
    while (!evidence.branchAfter) {
        const response = get(refEndpoint);
        assert.ok([sourceA, newerB].includes(response.object.sha), "Unexpected third branch revision");
        if (response.object.sha === newerB) {
            evidence.branchAfter = { observedAt: new Date().toISOString(), response };
            save();
        } else await delay();
    }
    const afterMove = Date.parse(evidence.branchAfter.observedAt);
    const scenarios = ["build-failure", "native-smoke-failure", "offline-smoke-failure"];
    while (evidence.children.length < scenarios.length) {
        const listing = get(
            `${prefix}/actions/workflows/firefox-selection-diagnostic.yml/runs?event=workflow_dispatch&branch=main&per_page=100`,
        );
        for (const scenario of scenarios) {
            if (evidence.children.some(child => child.scenario === scenario)) continue;
            const title = `Docker Build gate ${parentId}-${parentAttempt}-${scenario}-`;
            const candidates = listing.workflow_runs.filter(run => run.display_title?.startsWith(title));
            assert.ok(candidates.length <= 1, "Ambiguous child dispatch identity");
            const child = candidates[0];
            if (!child) continue;
            assert.equal(child.event, "workflow_dispatch");
            assert.equal(child.head_branch, "main");
            assert.equal(child.path.split("@")[0], ".github/workflows/firefox-selection-diagnostic.yml");
            assert.ok(Date.parse(child.created_at) > afterMove, "Child predates the observed branch advance");
            assert.notEqual(child.head_sha, newerB);
            const jobs = get(`${prefix}/actions/runs/${child.id}/attempts/${child.run_attempt}/jobs?per_page=100`);
            assert.equal(jobs.jobs.length, jobs.total_count, "Incomplete native child job collection");
            const suffix = `Build server debug image (${scenario})`;
            const matches = jobs.jobs.filter(job => job.name === suffix || job.name.endsWith(` / ${suffix}`));
            assert.ok(matches.length <= 1, "Ambiguous native debug job");
            if (matches.length === 0) continue;
            const job = matches[0];
            assert.equal(job.run_id, child.id);
            assert.equal(job.run_attempt, child.run_attempt);
            assert.equal(job.head_sha, child.head_sha);
            const checkId = Number(job.check_run_url.split("/").at(-1));
            assert.ok(Number.isSafeInteger(checkId) && checkId > 0);
            const workflowChecks = await checks(child.head_sha);
            const newerChecks = await checks(newerB);
            const current = workflowChecks.pages.flatMap(page => page.check_runs).filter(check => check.id === checkId);
            assert.equal(current.length, 1, "The native check was not observed in its commit check view");
            assert.equal(current[0].head_sha, child.head_sha);
            assert.ok(newerChecks.pages.every(page => page.check_runs.every(check => check.id !== checkId)),
                "The newer commit acquired the intentional diagnostic check");
            evidence.children.push({ scenario, child, job, checkId, workflowChecks, newerChecks });
            save();
            console.log(
                `Observed ${scenario}: child ${child.id}/${child.run_attempt}, check ${checkId} on ${child.head_sha}, absent from B.`,
            );
        }
        if (evidence.children.length < scenarios.length) await delay();
    }
    evidence.status = "commit-check-attribution-observed; parent-verdict-still-required";
    save();
    console.log(
        "Read-only capture complete. Reconcile every child ID with the parent's terminal evidence artifact before claiming acceptance.",
    );
} catch (error) {
    evidence.status = "inconclusive";
    evidence.failure = error.message;
    save();
    console.error(error.message);
    process.exitCode = 1;
}
