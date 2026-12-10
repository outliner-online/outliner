import fs from "node:fs";
import { pathToFileURL } from "node:url";

const READ_MAX_ATTEMPTS = 3;
const headers = token => ({ Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` });

async function readJson(url, options, description, fetchImpl, retry502 = false) {
    for (let read = 1; read <= READ_MAX_ATTEMPTS; read++) {
        let response;
        try {
            response = await fetchImpl(url, options);
        } catch (error) {
            if (read === READ_MAX_ATTEMPTS) {
                throw new Error(`${description}: interrupted read budget exhausted`, { cause: error });
            }
            continue;
        }
        if (!response.ok) {
            if (retry502 && response.status === 502 && read < READ_MAX_ATTEMPTS) continue;
            throw new Error(`${description}: HTTP ${response.status}`);
        }
        let body;
        try {
            body = await response.text();
        } catch (error) {
            if (read === READ_MAX_ATTEMPTS) {
                throw new Error(`${description}: interrupted read budget exhausted`, { cause: error });
            }
            continue;
        }
        try {
            return JSON.parse(body);
        } catch (error) {
            throw new Error(`${description}: malformed JSON`, { cause: error });
        }
    }
    throw new Error(`${description}: retry budget exhausted`);
}

async function readAttemptJobs(repository, runId, attempt, token, fetchImpl) {
    const base =
        `https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
    const jobs = [];
    const jobIds = new Set();
    let totalCount;
    for (let page = 1;; page++) {
        const url = page === 1 ? base : `${base}&page=${page}`;
        const payload = await readJson(url, { headers: headers(token) }, `Cannot read jobs for attempt ${attempt}`,
            fetchImpl, true);
        if (
            !payload || !Number.isSafeInteger(payload.total_count) || payload.total_count < 0
            || !Array.isArray(payload.jobs)
        ) {
            throw new Error(`Jobs response for attempt ${attempt} is invalid`);
        }
        if (totalCount === undefined) totalCount = payload.total_count;
        if (payload.total_count !== totalCount || jobs.length + payload.jobs.length > totalCount) {
            throw new Error(`Jobs response for attempt ${attempt} is incomplete or inconsistent`);
        }
        for (const job of payload.jobs) {
            if (!job || !Number.isSafeInteger(job.id) || job.id < 1) {
                throw new Error(`Jobs response for attempt ${attempt} contains an invalid job ID`);
            }
            if (jobIds.has(job.id)) {
                throw new Error(`Jobs response for attempt ${attempt} contains duplicate job ID ${job.id}`);
            }
            jobIds.add(job.id);
            jobs.push(job);
        }
        if (jobs.length === totalCount) return jobs;
        if (payload.jobs.length === 0 || payload.jobs.length < 100) {
            throw new Error(`Jobs response for attempt ${attempt} is incomplete`);
        }
    }
}

export async function collectNew4ShardOutcomes(repository, runId, currentAttempt, token, fetchImpl = fetch) {
    const shards = {};
    for (let attempt = 1; attempt <= currentAttempt; attempt++) {
        const runUrl = `https://api.github.com/repos/${repository}/actions/runs/${runId}/attempts/${attempt}`;
        const run = await readJson(runUrl, { headers: headers(token) }, `Cannot read workflow attempt ${attempt}`,
            fetchImpl);
        const rawAttemptStartedAt = run?.run_started_at;
        if (typeof rawAttemptStartedAt !== "string" || rawAttemptStartedAt.trim() === "") {
            throw new Error(`Workflow attempt ${attempt} has an invalid start time`);
        }
        const attemptStartedAt = new Date(rawAttemptStartedAt).getTime();
        if (!Number.isFinite(attemptStartedAt)) {
            throw new Error(`Workflow attempt ${attempt} has an invalid start time`);
        }

        const allJobs = await readAttemptJobs(repository, runId, attempt, token, fetchImpl);
        for (const index of [1, 2]) {
            const name = `e2e-test (new-4-${index})`;
            const jobs = allJobs.filter(job => {
                if (typeof job.name !== "string" || !(job.name === name || job.name.endsWith(` / ${name}`))) {
                    return false;
                }
                const rawStartedAt = job.started_at;
                const utcParts = typeof rawStartedAt === "string"
                    && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(rawStartedAt);
                const startedAt = utcParts ? Date.parse(rawStartedAt) : NaN;
                // The exact-attempt jobs API reports UTC timestamps. Date.parse
                // alone accepts shortened dates and normalizes impossible days.
                if (
                    !utcParts || !Number.isFinite(startedAt)
                    || new Date(startedAt).toISOString() !== `${utcParts[1]}.${(utcParts[2] ?? "").padEnd(3, "0")}Z`
                ) {
                    throw new Error(`Workflow attempt ${attempt} contains invalid ${name} start time`);
                }
                return startedAt >= attemptStartedAt;
            });
            if (jobs.length > 1) throw new Error(`Workflow attempt ${attempt} contains duplicate ${name} jobs`);
            if (jobs.length === 1) {
                const job = jobs[0];
                if (typeof job.conclusion !== "string") {
                    throw new Error(`Workflow attempt ${attempt} contains invalid ${name} evidence`);
                }
                shards[index] = { attempt, conclusion: job.conclusion, jobId: job.id };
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
