/** @feature ENV-5997c1a0 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectNew4ShardOutcomes } from "../ci/collect-new4-shard-outcomes.mjs";
import { runRequiredCheck, writeAttemptOneArtifacts, writeSuccessfulShardArtifact } from "./helpers/new4-gate-fixture";

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));
const shardName = "e2e-test / e2e-test (new-4-2)";
const response = (payload: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(payload) });

describe("ENV-5997c1a0: failed-job rerun attempt evidence", () => {
    const cases: Array<
        { label: string; name?: unknown; start?: unknown; error?: string; day?: string; unrelated?: boolean; }
    > = [
        { label: "named failing rerun", name: shardName },
        { label: "named unrelated row without a shard timestamp", name: "unrelated", unrelated: true },
        ...[
            ["missing", undefined],
            ["null", null],
            ["empty", ""],
            ["blank", " \t "],
            ["number", 2],
            ["object", {}],
            ["array", [shardName]],
        ].map(([label, name]) => ({ label: `${label} native job name`, name, error: "contains an invalid job name" })),
        { label: "UTC fractional seconds", name: shardName, start: "2026-11-21T11:00:00.123Z" },
        { label: "UTC tenths", name: shardName, start: "2026-11-21T11:00:00.1Z" },
        { label: "UTC hundredths", name: shardName, start: "2026-11-21T11:00:00.12Z" },
        { label: "valid leap day", name: shardName, start: "2028-02-29T11:00:00Z", day: "2028-02-29" },
        ...[
            ["missing", undefined],
            ["null", null],
            ["blank", " "],
            ["number", 2],
            ["impossible month day", "2026-11-31T11:00:00Z"],
            ["non-leap February day", "2027-02-29T11:00:00Z"],
            ["normalized midnight", "2026-11-21T24:00:00Z"],
            ["shortened", "2026-11-22"],
            ["missing UTC suffix", "2026-11-22T11:00:00"],
            ["offset", "2026-11-22T11:00:00+00:00"],
        ].map(([label, start]) => ({
            label: `${label} workflow start`,
            name: shardName,
            start,
            error: "Workflow attempt 2 has an invalid start time",
        })),
    ];

    it.each(cases)("$label", async scenario => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-attempt-evidence-"));
        temporary.push(directory);
        const runId = "attempt-evidence";
        const commit = "fixture-sha";
        const day = scenario.day ?? "2026-11-21";
        // Real verifier inputs prove both older successes and current execution;
        // a valid current native failure must still determine the verdict.
        writeAttemptOneArtifacts(directory, runId, commit);
        writeSuccessfulShardArtifact(directory, runId, commit, 2, 2);
        const outcomesFile = path.join(directory, "outcomes.json");
        const calls: string[] = [];
        const collection = collectNew4ShardOutcomes("outliner-online/outliner", runId, 2, "fixture-token",
            async url => {
                const route = new URL(url).pathname.split(`/runs/${runId}`)[1] + new URL(url).search;
                calls.push(route);
                const current = route.includes("/attempts/2");
                if (!route.includes("/jobs")) {
                    const start = "start" in scenario ? scenario.start : `${day}T11:00:00Z`;
                    return response({ run_started_at: current ? start : `${day}T10:00:00Z` });
                }
                const jobs: Array<{ id: number; name?: unknown; started_at?: string; conclusion: string; }> = [1, 2]
                    .map(index => ({
                        id: index,
                        name: `e2e-test / e2e-test (new-4-${index})`,
                        started_at: `${day}T10:01:00Z`,
                        conclusion: "success",
                    }));
                if (current) {
                    jobs.push({
                        id: 22,
                        name: scenario.name,
                        conclusion: "failure",
                        ...(scenario.unrelated ? {} : { started_at: `${day}T11:01:00Z` }),
                    });
                }
                return response({ total_count: jobs.length, jobs });
            }).then(outcomes => {
                fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
                return outcomes;
            });
        let collectionError: unknown;
        const outcomes = await collection.catch(error => {
            collectionError = error;
            return undefined;
        });
        // Always run the required verifier, even if a regression lets collection
        // return stale successes instead of rejecting malformed evidence.
        const gate = runRequiredCheck(directory, outcomesFile, runId, commit);
        expect(gate.status, gate.stderr).toBe(scenario.unrelated ? 0 : 1);
        if (scenario.error) {
            expect(collectionError).toBeInstanceOf(Error);
            expect(String(collectionError)).toContain(scenario.error);
            expect(fs.existsSync(outcomesFile)).toBe(false);
        } else {
            expect(collectionError).toBeUndefined();
            expect(outcomes?.shards).toEqual({
                1: { attempt: 1, conclusion: "success", jobId: 1 },
                2: scenario.unrelated
                    ? { attempt: 1, conclusion: "success", jobId: 2 }
                    : { attempt: 2, conclusion: "failure", jobId: 22 },
            });
        }
        expect(calls).toEqual([
            "/attempts/1",
            "/attempts/1/jobs?per_page=100",
            "/attempts/2",
            ...(scenario.error?.includes("invalid start time") ? [] : ["/attempts/2/jobs?per_page=100"]),
        ]);
        if (scenario.error) expect(gate.stderr).toContain("Cannot read native shard outcomes");
        else if (!scenario.unrelated) {
            expect(gate.stderr).toContain("new-4-2 job concluded failure");
            expect(gate.stderr).not.toContain("Cannot read execution context");
        }
    });
});
