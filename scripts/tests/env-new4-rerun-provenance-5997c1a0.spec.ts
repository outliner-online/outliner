/** @feature ENV-5997c1a0 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { collectNew4ShardOutcomes } from "../ci/collect-new4-shard-outcomes.mjs";
import { runRequiredCheck, writeAttemptOneArtifacts } from "./helpers/new4-gate-fixture";

const root = fileURLToPath(new URL("../../", import.meta.url));
const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));

const job = (index: number, startedAt: string, conclusion = "success") => ({
    id: Number(`${index}${startedAt === "2026-11-21T10:01:00Z" ? 1 : 2}`),
    name: `e2e-test / e2e-test (new-4-${index})`,
    started_at: startedAt,
    conclusion,
});

function observedAttemptFetch(rerunSecondShard: boolean) {
    const payloads = new Map([
        ["/attempts/1", { run_started_at: "2026-11-21T10:00:00Z" }],
        ["/attempts/1/jobs", { jobs: [job(1, "2026-11-21T10:01:00Z"), job(2, "2026-11-21T10:01:00Z")] }],
        ["/attempts/2", { run_started_at: "2026-11-21T11:00:00Z" }],
        ["/attempts/2/jobs", {
            jobs: [
                // GitHub repeats retained jobs in the later attempt response with their original timestamps.
                job(1, "2026-11-21T10:01:00Z"),
                job(2, "2026-11-21T10:01:00Z"),
                ...(rerunSecondShard ? [job(2, "2026-11-21T11:01:00Z", "failure")] : []),
            ],
        }],
    ]);
    return async (url: string) => {
        const suffix = [...payloads.keys()].find(key =>
            url.includes(key) && (key.endsWith("jobs") === url.includes("/jobs"))
        );
        const payload = suffix && payloads.get(suffix);
        return { ok: Boolean(payload), status: payload ? 200 : 404, json: async () => payload };
    };
}

describe("ENV-5997c1a0: failed-job rerun provenance", () => {
    it.each([
        [false, 0, "retains successful evidence when neither target shard reruns"],
        [true, 1, "rejects stale success when a target shard genuinely reruns and fails"],
    ])("%s", async (rerunSecondShard, expectedStatus, _description) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "new4-rerun-"));
        temporary.push(directory);
        const runId = "44926075930";
        const commit = "merge-head";
        writeAttemptOneArtifacts(directory, runId, commit);
        const outcomes = await collectNew4ShardOutcomes(
            "outliner-online/outliner",
            runId,
            2,
            "fixture-token",
            observedAttemptFetch(rerunSecondShard),
        );
        const outcomesFile = path.join(directory, "outcomes.json");
        fs.writeFileSync(outcomesFile, JSON.stringify(outcomes));
        // Execute the exact final step of the production required-check job,
        // rather than bypassing that wiring by invoking the verifier directly.
        const result = runRequiredCheck(directory, outcomesFile, runId, commit);
        expect(result.status).toBe(expectedStatus);
        expect(outcomes.shards[1].attempt).toBe(1);
        expect(outcomes.shards[2].attempt).toBe(rerunSecondShard ? 2 : 1);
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
