import fs from "node:fs";
import { pathToFileURL } from "node:url";

const jobsPageSize = 10;
const maximumJobPages = 100;

async function readAttemptJobs(repository, runId, attempt, token, fetchImpl) {
    const jobs = [];
    let expectedTotal;
    for (let page = 1; page <= maximumJobPages; page++) {
        const response = await fetchImpl(
            `https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=${jobsPageSize}&page=${page}`,
            { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` } },
        );
        if (!response.ok) throw new Error(`Cannot read jobs page ${page} for attempt ${attempt}: ${response.status}`);
        const payload = await response.json();
        if (!Array.isArray(payload.jobs)) throw new Error(`Jobs page ${page} for attempt ${attempt} has no jobs array`);
        if (Number.isInteger(payload.total_count)) {
            if (expectedTotal !== undefined && expectedTotal !== payload.total_count) {
                throw new Error(`Job inventory changed while reading attempt ${attempt}`);
            }
            expectedTotal = payload.total_count;
        }
        jobs.push(...payload.jobs);
        if (expectedTotal !== undefined ? jobs.length >= expectedTotal : payload.jobs.length < jobsPageSize) {
            if (expectedTotal !== undefined && jobs.length !== expectedTotal) {
                throw new Error(`Job inventory for attempt ${attempt} expected ${expectedTotal}, read ${jobs.length}`);
            }
            return jobs;
        }
    }
    throw new Error(`Job inventory for attempt ${attempt} exceeds ${maximumJobPages * jobsPageSize} jobs`);
}

export async function collectNew4ShardOutcomes(repository, runId, currentAttempt, token, fetchImpl = fetch) {
    const shards = {};
    for (let attempt = 1; attempt <= currentAttempt; attempt++) {
        const runResponse = await fetchImpl(
            `https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}`,
            { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` } },
        );
        if (!runResponse.ok) throw new Error(`Cannot read workflow attempt ${attempt}: ${runResponse.status}`);
        const attemptStartedAt = new Date((await runResponse.json()).run_started_at).getTime();
        if (!Number.isFinite(attemptStartedAt)) throw new Error(`Workflow attempt ${attempt} has no start time`);

        const attemptJobs = await readAttemptJobs(repository, runId, attempt, token, fetchImpl);
        for (const index of [1, 2]) {
            const name = `e2e-test (new-4-${index})`;
            const jobs = attemptJobs.filter(job =>
                (job.name === name || job.name.endsWith(` / ${name}`))
                && new Date(job.started_at).getTime() >= attemptStartedAt
            );
            if (jobs.length > 1) throw new Error(`Workflow attempt ${attempt} contains duplicate ${name} jobs`);
            if (jobs.length === 1) {
                shards[index] = { attempt, conclusion: jobs[0].conclusion, jobId: jobs[0].id };
            }
        }
    }
    return { runId, currentAttempt, shards };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [repository, runId, currentAttemptText, output] = process.argv.slice(2);
    const currentAttempt = Number(currentAttemptText);
    if (!repository || !runId || !Number.isInteger(currentAttempt) || currentAttempt < 1 || !output) {
        throw new Error("usage: collect-new4-shard-outcomes.mjs REPOSITORY RUN_ID CURRENT_ATTEMPT OUTPUT");
    }
    if (!process.env.GH_TOKEN) throw new Error("GH_TOKEN is required");
    const outcomes = await collectNew4ShardOutcomes(repository, runId, currentAttempt, process.env.GH_TOKEN);
    fs.writeFileSync(output, JSON.stringify(outcomes, null, 2) + "\n");
}
