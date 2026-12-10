/** @feature ENV-5997c1a0 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectNew4ShardOutcomes } from "../ci/collect-new4-shard-outcomes.mjs";
import { runRequiredCheck, writeAttemptOneArtifacts } from "./helpers/new4-gate-fixture";

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));
const runId = "required-evidence";
const commit = "fixture-sha";
const startedAt = "2026-11-21T10:01:00Z";
const response = (payload: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });
const job = (index: number) => ({
    id: index,
    name: `e2e-test / e2e-test (new-4-${index})`,
    started_at: startedAt,
    conclusion: "success",
});
function fixture() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-required-evidence-"));
    temporary.push(directory);
    writeAttemptOneArtifacts(directory, runId, commit);
    return { directory, outcomesFile: path.join(directory, "outcomes.json") };
}

describe("ENV-5997c1a0: complete authoritative evidence reaches the required check", () => {
    it.each([
        ["retained control", startedAt],
        ["null", null],
        ["missing", undefined],
        ["malformed", "not-a-date"],
        ["shortened", "1"],
        ["impossible date", "2026-02-31T11:01:00Z"],
        ["empty", ""],
        ["whitespace", "   "],
        ["non-string", 0],
    ])("validates matching job start times before retaining older success: %s", async (label, timestamp) => {
        const { directory, outcomesFile } = fixture();
        const calls: string[] = [];
        const collection = collectNew4ShardOutcomes("outliner-online/outliner", runId, 2, "fixture-token",
            async url => {
                calls.push(url);
                const attemptTwo = url.includes("/attempts/2");
                if (!url.includes("/jobs")) {
                    return response({ run_started_at: `2026-11-21T${attemptTwo ? "11" : "10"}:00:00Z` });
                }
                const jobs: Array<Omit<ReturnType<typeof job>, "started_at"> & { started_at?: unknown; }> = [job(1),
                    job(2)];
                if (attemptTwo) {
                    // A distinct matching row cannot disappear during date filtering.
                    if (label !== "retained control") {
                        jobs.push({ ...job(2), id: 22, started_at: timestamp, conclusion: "failure" });
                    }
                    // Unrelated rows do not establish shard provenance or require shard timestamps.
                    jobs.push({
                        id: 99,
                        name: "unrelated",
                        conclusion: "success",
                    });
                }
                return response({ total_count: jobs.length, jobs });
            }).then(outcomes => {
                fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
                return outcomes;
            });
        if (label === "retained control") {
            expect((await collection).shards).toEqual({
                1: { attempt: 1, conclusion: "success", jobId: 1 },
                2: { attempt: 1, conclusion: "success", jobId: 2 },
            });
        } else {
            await expect(collection).rejects.toThrow(
                "Workflow attempt 2 contains invalid e2e-test (new-4-2) start time",
            );
            expect(fs.existsSync(outcomesFile)).toBe(false);
        }
        expect(calls.map(url => new URL(url).pathname.split(`/runs/${runId}`)[1] + new URL(url).search)).toEqual([
            "/attempts/1",
            "/attempts/1/jobs?per_page=100",
            "/attempts/2",
            "/attempts/2/jobs?per_page=100",
        ]);
        const gate = runRequiredCheck(directory, outcomesFile, runId, commit);
        expect(gate.status, gate.stderr).toBe(label === "retained control" ? 0 : 1);
        if (label !== "retained control") expect(gate.stderr).toContain("Cannot read native shard outcomes");
    });

    it.each([false, true])("requires a complete later page after interrupted reads (exhausted=%s)", async exhausted => {
        const { directory, outcomesFile } = fixture();
        const calls: string[] = [];
        const base = `https://api.github.com/repos/outliner-online/outliner/actions/runs/${runId}/attempts/1`;
        let laterReads = 0;
        const collection = collectNew4ShardOutcomes("outliner-online/outliner", runId, 1, "fixture-token",
            async url => {
                calls.push(url);
                if (!url.includes("/jobs")) return response({ run_started_at: "2026-11-21T10:00:00Z" });
                if (!url.includes("&page=2")) {
                    // Both passing targets are already visible: accepting this partial page would falsely pass.
                    const filler = Array.from({ length: 98 }, (_, index) => ({ id: 100 + index, name: "unrelated" }));
                    return response({ total_count: 101, jobs: [job(1), job(2), ...filler] });
                }
                laterReads++;
                if (exhausted || laterReads === 1) {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => {
                            throw new TypeError("terminated");
                        },
                    };
                }
                return response({ total_count: 101, jobs: [{ id: 200, name: "unrelated" }] });
            }).then(outcomes => {
                fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
                return outcomes;
            });
        if (exhausted) {
            await expect(collection).rejects.toThrow(
                "Cannot read jobs for attempt 1: interrupted read budget exhausted",
            );
            expect(fs.existsSync(outcomesFile)).toBe(false);
        } else {
            expect((await collection).shards).toEqual({
                1: { attempt: 1, conclusion: "success", jobId: 1 },
                2: { attempt: 1, conclusion: "success", jobId: 2 },
            });
        }
        expect(calls).toEqual([base, `${base}/jobs?per_page=100`,
            ...Array(exhausted ? 3 : 2).fill(`${base}/jobs?per_page=100&page=2`)]);
        const gate = runRequiredCheck(directory, outcomesFile, runId, commit, 1);
        expect(gate.status, gate.stderr).toBe(exhausted ? 1 : 0);
        if (exhausted) expect(gate.stderr).toContain("Cannot read native shard outcomes");
    });
});
