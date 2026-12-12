#!/usr/bin/env node
// Obtain one complete attempt collection before runner recovery can classify it.
import { spawnSync } from "node:child_process";

const [repository, run, attempt] = process.argv.slice(2);
const deadline = performance.now() + 240_000;
const maxRequests = 32;
let requests = 0;

class RetryableRead extends Error {}

function request(endpoint) {
    for (let retry = 0; retry < 3; retry++) {
        const remaining = deadline - performance.now();
        if (remaining <= 0 || requests >= maxRequests) throw new Error("Jobs read budget exhausted");
        requests++;
        const response = spawnSync("gh", ["api", "--include", "--method", "GET", endpoint], {
            encoding: "utf8",
            timeout: Math.max(1, Math.min(30_000, Math.floor(remaining))),
            killSignal: "SIGKILL",
            maxBuffer: 16 * 1024 * 1024,
        });
        const status = /^HTTP\/[\d.]+\s+(\d{3})(?:\s|$)/.exec(response.stdout ?? "")?.[1];
        if (response.status === 0 && status === "200") {
            const boundary = /\r?\n\r?\n/.exec(response.stdout);
            if (!boundary) throw new Error("Invalid jobs response headers");
            return JSON.parse(response.stdout.slice(boundary.index + boundary[0].length));
        }
        const retryable = response.error?.code === "ETIMEDOUT"
            || (response.status === 1 && ["502", "503", "504"].includes(status));
        const diagnostic = `HTTP ${status ?? "unknown"}, gh exit ${
            response.status ?? response.error?.code ?? "unknown"
        }`;
        if (!retryable) throw new Error(`Jobs read unavailable (${diagnostic})`);
        if (retry === 2) throw new RetryableRead(`Jobs read unavailable (${diagnostic})`);
        const delay = (retry + 1) * 2000;
        if (deadline - performance.now() <= delay) throw new Error("Jobs read budget exhausted");
        console.error(
            `::warning::Jobs evidence unavailable for ${repository} run ${run} attempt ${attempt} (${diagnostic}); retrying read ${
                retry + 2
            }/3 in ${delay / 1000}s.`,
        );
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
}

function collect(pageSize) {
    const jobs = [];
    const ids = new Set();
    let total;
    for (let page = 1;; page++) {
        const suffix = page === 1 ? "" : `&page=${page}`;
        const body = request(
            `repos/${repository}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=${pageSize}${suffix}`,
        );
        if (!body || !Number.isSafeInteger(body.total_count) || body.total_count < 0 || !Array.isArray(body.jobs)) {
            throw new Error("Invalid jobs collection or total_count");
        }
        if (total !== undefined && total !== body.total_count) throw new Error("Invalid changing jobs total_count");
        total = body.total_count;
        if (body.jobs.length !== Math.min(pageSize, total - jobs.length)) {
            throw new Error("Invalid incomplete jobs page");
        }
        for (const job of body.jobs) {
            if (
                !job || !Number.isSafeInteger(job.id) || job.id <= 0 || ids.has(job.id)
                || !Number.isSafeInteger(job.run_id) || String(job.run_id) !== run
                || (Object.hasOwn(job, "run_attempt")
                    && (!Number.isSafeInteger(job.run_attempt) || String(job.run_attempt) !== attempt))
            ) {
                throw new Error("Invalid duplicate job or wrong run/attempt identity");
            }
            ids.add(job.id);
            jobs.push(job);
        }
        if (jobs.length === total) return { total_count: total, jobs };
    }
}

try {
    let result;
    try {
        result = collect(100);
    } catch (error) {
        if (!(error instanceof RetryableRead)) throw error;
        console.error(
            `::warning::Large jobs read unavailable for ${repository} run ${run} attempt ${attempt}; restarting exact collection with page size 10.`,
        );
        result = collect(10);
    }
    if (performance.now() >= deadline) throw new Error("Jobs read budget exhausted");
    process.stdout.write(JSON.stringify(result));
} catch (error) {
    // Never echo an arbitrary API body or credentials into the workflow log.
    const reason = error instanceof SyntaxError ? "Invalid jobs JSON" : error.message;
    console.error(
        `::error::Jobs evidence unavailable for ${repository} run ${run} attempt ${attempt}: ${reason}; no rerun requested.`,
    );
    process.exitCode = 1;
}
