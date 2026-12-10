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
    text: async () => JSON.stringify(payload),
});

function controlledFetch(jobStatuses: number[], calls: string[]) {
    return async (url: string) => {
        const route = new URL(url).pathname + new URL(url).search;
        calls.push(route);
        if (!route.includes("/jobs")) return response(200, { run_started_at: "2026-11-21T10:00:00Z" });
        const status = jobStatuses.shift() ?? 500;
        return response(status, {
            total_count: 2,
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
const jobs = `${attempt}/jobs?per_page=25`;

describe("ENV-5997c1a0: attempt job read retries", () => {
    it.each([1, 2])("recovers after %i failed 502 reads and feeds outcomes to the production gate", async failures => {
        const calls: string[] = [];
        const outcomes = await collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            controlledFetch([...Array(failures).fill(502), 200], calls),
        );
        expect(calls).toEqual([attempt, ...Array(failures + 1).fill(jobs)]);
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

    it("rejects successful job responses without authoritative job IDs", async () => {
        const calls: string[] = [];
        const fetchWithoutIds = controlledFetch([200], calls);
        await expect(collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            async url => {
                const result = await fetchWithoutIds(url);
                const payload = JSON.parse(await result.text()) as { jobs?: Array<{ id?: number; }>; };
                if (payload.jobs) {
                    for (const job of payload.jobs) delete job.id;
                }
                return { ...result, text: async () => JSON.stringify(payload) };
            },
        )).rejects.toThrow("contains an invalid job ID");
    });

    it.each([
        ["null", null],
        ["missing", undefined],
    ])("rejects a %s attempt start timestamp before jobs can produce a passing gate", async (_case, startedAt) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-invalid-start-"));
        temporary.push(directory);
        writeAttemptOneArtifacts(directory, "retry-fixture", "retry-sha");
        const outcomesFile = path.join(directory, "outcomes.json");
        const calls: string[] = [];

        await expect(collectNew4ShardOutcomes(
            "outliner-online/outliner",
            "retry-fixture",
            1,
            "fixture-token",
            async url => {
                calls.push(new URL(url).pathname + new URL(url).search);
                if (!url.includes("/jobs")) return response(200, { run_started_at: startedAt });
                return response(200, {
                    total_count: 2,
                    jobs: [1, 2].map(index => ({
                        id: 100 + index,
                        name: `e2e-test / e2e-test (new-4-${index})`,
                        started_at: "2026-11-21T10:01:00Z",
                        conclusion: "success",
                    })),
                });
            },
        )).rejects.toThrow("Workflow attempt 1 has an invalid start time");
        expect(calls).toEqual([attempt]);
        expect(fs.existsSync(outcomesFile)).toBe(false);
        expect(runRequiredCheck(directory, outcomesFile, "retry-fixture", "retry-sha", 1).status).not.toBe(0);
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
