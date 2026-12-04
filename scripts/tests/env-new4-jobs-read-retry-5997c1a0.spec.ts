/** @feature ENV-5997c1a0 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectNew4ShardOutcomes } from "../ci/collect-new4-shard-outcomes.mjs";
import { runRequiredCheck, writeAttemptOneArtifacts } from "./helpers/new4-gate-fixture";

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));

const response = (status: number, payload = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
});

function controlledFetch(jobStatuses: number[], calls: string[]) {
    return async (url: string) => {
        const route = new URL(url).pathname + new URL(url).search;
        calls.push(route);
        if (!route.includes("/jobs")) return response(200, { run_started_at: "2026-11-21T10:00:00Z" });
        const status = jobStatuses.shift() ?? 500;
        return response(status, {
            jobs: [1, 2].map(index => ({
                id: 100 + index,
                name: `e2e-test / e2e-test (new-4-${index})`,
                started_at: "2026-11-21T10:01:00Z",
                conclusion: "success",
            })),
        });
    };
}

const attempt = "/repos/outliner-online/outliner/actions/runs/retry-fixture/attempts/1";
const jobs = `${attempt}/jobs?per_page=100`;

describe("ENV-5997c1a0: attempt job read retries", () => {
    it("retries only the failed 502 read and feeds recovered outcomes to the production gate", async () => {
        const calls: string[] = [];
        const outcomes = await collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            controlledFetch([502, 200], calls),
        );
        expect(calls).toEqual([attempt, jobs, jobs]);
        expect(outcomes.shards).toEqual({
            1: { attempt: 1, conclusion: "success", jobId: 101 },
            2: { attempt: 1, conclusion: "success", jobId: 102 },
        });

        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-retry-"));
        temporary.push(directory);
        writeAttemptOneArtifacts(directory, "retry-fixture", "retry-sha");
        const outcomesFile = path.join(directory, "outcomes.json");
        fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
        const gate = runRequiredCheck(directory, outcomesFile, "retry-fixture", "retry-sha", 1);
        expect(gate.status, gate.stderr.toString()).toBe(0);
    });

    it("rejects successful job responses without authoritative job IDs despite passing artifacts", async () => {
        const calls: string[] = [];
        const fetchWithoutIds = controlledFetch([200], calls);
        const outcomes = await collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            async url => {
                const result = await fetchWithoutIds(url);
                const payload = await result.json() as { jobs?: Array<{ id?: number; }>; };
                if (payload.jobs) {
                    for (const job of payload.jobs) delete job.id;
                }
                return { ...result, json: async () => payload };
            },
        );
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-invalid-job-"));
        temporary.push(directory);
        writeAttemptOneArtifacts(directory, "retry-fixture", "retry-sha");
        const outcomesFile = path.join(directory, "outcomes.json");
        fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
        const gate = runRequiredCheck(directory, outcomesFile, "retry-fixture", "retry-sha", 1);
        expect(gate.status).not.toBe(0);
    });

    it("exhausts a three-read budget without emitting unverified outcomes", async () => {
        const calls: string[] = [];
        await expect(collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            controlledFetch([502, 502, 502], calls),
        )).rejects.toThrow("Cannot read jobs for attempt 1: HTTP 502");
        expect(calls).toEqual([attempt, jobs, jobs, jobs]);
    });

    it.each([401, 403, 429])("does not retry nonretryable access status %i", async status => {
        const calls: string[] = [];
        await expect(collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            controlledFetch([status], calls),
        )).rejects.toThrow(`Cannot read jobs for attempt 1: HTTP ${status}`);
        expect(calls).toEqual([attempt, jobs]);
    });
});
