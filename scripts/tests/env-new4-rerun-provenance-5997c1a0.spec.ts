/** @feature ENV-5997c1a0 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { collectNew4ShardOutcomes } from "../ci/collect-new4-shard-outcomes.mjs";
import { runRequiredCheck, writeAttemptOneArtifacts, writeSuccessfulShardArtifact } from "./helpers/new4-gate-fixture";

const root = fileURLToPath(new URL("../../", import.meta.url));
const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));

const job = (index: number, startedAt: string, conclusion: string | null = "success") => ({
    id: Number(`${index}${startedAt === "2026-11-21T10:01:00Z" ? 1 : 2}`),
    name: `e2e-test / e2e-test (new-4-${index})`,
    started_at: startedAt,
    conclusion,
});

function observedAttemptFetch(rerunSecondShard: "none" | "success" | "failure" | null, calls: string[]) {
    const payloads = new Map([
        ["/attempts/1", { run_started_at: "2026-11-21T10:00:00Z" }],
        ["/attempts/1/jobs", {
            total_count: 2,
            jobs: [job(1, "2026-11-21T10:01:00Z"), job(2, "2026-11-21T10:01:00Z")],
        }],
        ["/attempts/2", { run_started_at: "2026-11-21T11:00:00Z" }],
        ["/attempts/2/jobs", {
            total_count: 70,
            jobs: [
                // GitHub repeats retained jobs in the later attempt response with their original timestamps.
                job(1, "2026-11-21T10:01:00Z"),
                job(2, "2026-11-21T10:01:00Z"),
                ...Array.from({ length: rerunSecondShard === "none" ? 68 : 67 }, (_, index) => ({
                    id: 1000 + index,
                    name: `unrelated-${index}`,
                })),
                ...(rerunSecondShard === "none"
                    ? []
                    : [job(2, "2026-11-21T11:01:00Z", rerunSecondShard)]),
            ],
        }],
    ]);
    let attemptTwoJobsReads = 0;
    return async (url: string) => {
        const route = new URL(url).pathname + new URL(url).search;
        calls.push(route);
        if (route.includes("/attempts/2/jobs") && attemptTwoJobsReads++ === 0) {
            return { ok: false, status: 502, text: async () => "{}" };
        }
        const suffix = [...payloads.keys()].find(key =>
            url.includes(key) && (key.endsWith("jobs") === url.includes("/jobs"))
        );
        let payload = suffix && payloads.get(suffix);
        if (payload && "jobs" in payload) {
            const page = Number(new URL(url).searchParams.get("page") ?? 1);
            payload = { ...payload, jobs: payload.jobs.slice((page - 1) * 25, page * 25) };
        }
        return { ok: Boolean(payload), status: payload ? 200 : 404, text: async () => JSON.stringify(payload) };
    };
}

describe("ENV-5997c1a0: failed-job rerun provenance", () => {
    it.each([
        ["none", 0, "retains successful evidence when neither target shard reruns"],
        ["success", 0, "accepts a successful second-shard rerun after a recovered jobs read"],
        ["failure", 1, "rejects stale success when a target shard genuinely reruns and fails"],
        [null, 1, "rejects a pending current target on page 3 instead of retaining old success"],
    ])("%s", async (rerunSecondShard, expectedStatus, _description) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-rerun-"));
        temporary.push(directory);
        const runId = "44926075930";
        const commit = "merge-head";
        writeAttemptOneArtifacts(directory, runId, commit);
        if (rerunSecondShard !== "none") {
            writeSuccessfulShardArtifact(directory, runId, commit, 2, 2);
        }
        const calls: string[] = [];
        const collection = collectNew4ShardOutcomes(
            "outliner-online/outliner",
            runId,
            2,
            "fixture-token",
            observedAttemptFetch(rerunSecondShard, calls),
        );
        const outcomesFile = path.join(directory, "outcomes.json");
        let outcomes: Awaited<ReturnType<typeof collectNew4ShardOutcomes>> | undefined;
        if (rerunSecondShard === null) {
            await expect(collection).rejects.toThrow("Workflow attempt 2 contains invalid e2e-test (new-4-2) evidence");
            expect(fs.existsSync(outcomesFile)).toBe(false);
        } else {
            outcomes = await collection;
            fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
        }
        // Execute the exact final step of the production required-check job,
        // rather than bypassing that wiring by invoking the verifier directly.
        const result = runRequiredCheck(directory, outcomesFile, runId, commit);
        expect(result.status).toBe(expectedStatus);
        if (rerunSecondShard === null) expect(result.stderr).toContain("Cannot read native shard outcomes");
        if (rerunSecondShard === "failure") {
            expect(result.stderr).toContain("new-4-2 job concluded failure");
            expect(result.stderr).not.toContain("Cannot read execution context");
        }
        const run = `/repos/outliner-online/outliner/actions/runs/${runId}`;
        expect(calls).toEqual([
            `${run}/attempts/1`,
            `${run}/attempts/1/jobs?per_page=25`,
            `${run}/attempts/2`,
            `${run}/attempts/2/jobs?per_page=25`,
            `${run}/attempts/2/jobs?per_page=25`,
            `${run}/attempts/2/jobs?per_page=25&page=2`,
            `${run}/attempts/2/jobs?per_page=25&page=3`,
        ]);
        if (rerunSecondShard !== null) {
            expect(outcomes?.shards).toEqual({
                1: { attempt: 1, conclusion: "success", jobId: 11 },
                2: rerunSecondShard === "none"
                    ? { attempt: 1, conclusion: "success", jobId: 21 }
                    : { attempt: 2, conclusion: rerunSecondShard, jobId: 22 },
            });
        }
    });

    it("keeps the calling workflow and unchanged Firefox verification connected", () => {
        const caller = parse(fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
        expect(caller.jobs["e2e-test"].uses).toBe("./.github/workflows/ci-test-e2e.yml");
        const reusable = parse(fs.readFileSync(path.join(root, ".github/workflows/ci-test-e2e.yml"), "utf8"));
        const projects = reusable.jobs["e2e-test"].strategy.matrix.project;
        expect(projects.filter((project: string) => project.startsWith("firefox-selection-"))).toEqual([
            "firefox-selection-core-4",
            "firefox-selection-core-4b",
            "firefox-selection-new",
            "firefox-selection-basic",
        ]);
        expect(reusable.jobs["new-4-complete"].name).toBe("e2e-test (new-4)");
    });
});
