import fs from "node:fs";
import { pathToFileURL } from "node:url";

const JOBS_READ_MAX_ATTEMPTS = 3;

async function readAttemptJobs(repository, runId, attempt, token, fetchImpl) {
    const url =
        `https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
    const options = { headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` } };
    for (let read = 1; read <= JOBS_READ_MAX_ATTEMPTS; read++) {
        const response = await fetchImpl(url, options);
        if (response.ok) return response.json();
        if (response.status !== 502 || read === JOBS_READ_MAX_ATTEMPTS) {
            throw new Error(`Cannot read jobs for attempt ${attempt}: HTTP ${response.status}`);
        }
    }
    throw new Error(`Cannot read jobs for attempt ${attempt}: retry budget exhausted`);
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

        const payload = await readAttemptJobs(repository, runId, attempt, token, fetchImpl);
        for (const index of [1, 2]) {
            const name = `e2e-test (new-4-${index})`;
            const jobs = payload.jobs.filter(job =>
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
