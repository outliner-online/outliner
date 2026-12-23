import { describe, expect, test } from "vitest";
import { findMatchingRun, runNegativeGateScenarios } from "../ci/verify-server-debug-image-negative-gates.mjs";

const sourceSha = "a".repeat(40);
const newerSha = "b".repeat(40);
const workflowSha = "c".repeat(40);

async function runControl(mode: "moved" | "unchanged" | "wrong-source" | "missing" | "wrong-attempt") {
    // A controlled GitHub HTTP boundary models dispatch attribution separately
    // from the source checkout, native step evidence, and parent verification.
    const checkHeads: string[] = [];
    const testedSources: string[] = [];
    const deletes: number[] = [];
    const records: any[] = [];
    let selected: any;
    let job: any;
    let id = 0;
    const github = async (path: string, init?: { method?: string; body?: string; }) => {
        if (path.endsWith("/dispatches")) {
            const { ref, inputs } = JSON.parse(init!.body!);
            const branchHead = mode === "unchanged" ? sourceSha : newerSha;
            const attributed = ref === "main" ? workflowSha : branchHead;
            checkHeads.push(attributed);
            expect(ref).toBe("main");
            expect(inputs["debug-source-sha"]).toBe(sourceSha);
            expect(inputs.revision).toBe(sourceSha);
            testedSources.push(inputs["debug-source-sha"]);
            const scenario = inputs["debug-verification-scenario"];
            selected = {
                id: ++id,
                run_attempt: 1,
                head_sha: attributed,
                head_branch: ref,
                event: "workflow_dispatch",
                path: ".github/workflows/firefox-selection-diagnostic.yml",
                display_title: `Docker Build gate ${inputs["verification-token"]}`,
                created_at: new Date(1000).toISOString(),
                status: "completed",
                conclusion: "failure",
            };
            const conclusions = {
                "Checkout repository": "success",
                [`Verify immutable source revision ${mode === "wrong-source" ? newerSha : sourceSha}`]: "success",
                "Set up Docker Buildx": "success",
                "Build server debug image": scenario === "build-failure" ? "failure" : "success",
                "Export server debug image cache": scenario === "build-failure" ? "skipped" : "success",
                "Report incomplete server debug image cache export": "skipped",
                "Verify native modules load in the built image": scenario === "build-failure"
                    ? "skipped"
                    : scenario === "native-smoke-failure"
                    ? "failure"
                    : "success",
                "Verify both SQLite bindings and SQL engines in the debug image": scenario === "build-failure"
                    ? "skipped"
                    : scenario === "offline-smoke-failure"
                    ? "failure"
                    : "success",
                "Verify controlled server debug-image outcome": "success",
                "Upload server debug-image control evidence": "success",
            };
            job = {
                id: id + 10,
                run_id: id,
                run_attempt: mode === "wrong-attempt" ? 2 : 1,
                head_sha: attributed,
                name: `Build server debug image (${scenario})`,
                status: "completed",
                conclusion: "failure",
                steps: Object.entries(conclusions).filter(([name]) =>
                    mode !== "missing" || !name.startsWith("Verify immutable source")
                ).map(([name, conclusion]) => ({ name, conclusion })),
            };
            return;
        }
        if (path.includes("/runs?")) return { total_count: 1, workflow_runs: [selected] };
        if (path.endsWith("/jobs?per_page=100")) return { total_count: 1, jobs: [job] };
        if (init?.method === "DELETE") {
            deletes.push(selected.id);
            return;
        }
        if (path.endsWith(`/attempts/${selected.run_attempt}`)) return selected;
        throw new Error(`Unexpected native request ${path}`);
    };
    let error: unknown;
    try {
        await runNegativeGateScenarios({
            github,
            repository: "owner/repo",
            diagnosticRef: "main",
            headSha: sourceSha,
            parentRunId: "200",
            parentRunAttempt: "1",
            record: (row: any) => records.push(row),
            deadlineAt: 100_000,
            now: () => 1000,
            wait: async () => {},
        });
    } catch (caught) {
        error = caught;
    }
    return { error, checkHeads, testedSources, deletes, records };
}

describe("immutable Docker diagnostic source and native check attribution", () => {
    test.each(["moved", "unchanged"] as const)("keeps parent source A when the PR branch is %s", async (mode) => {
        const result = await runControl(mode);
        expect(result.error).toBeUndefined();
        expect(result.testedSources).toEqual([sourceSha, sourceSha, sourceSha]);
        expect(result.checkHeads).toEqual([workflowSha, workflowSha, workflowSha]);
        expect(result.checkHeads).not.toContain(newerSha);
        expect(result.records.map((row) => row.sourceSha)).toEqual(result.testedSources);
        expect(result.records.every((row) => row.workflowConclusion === "failure")).toBe(true);
        expect(result.deletes).toEqual([1, 2, 3]);
    });

    test.each(["wrong-source", "missing", "wrong-attempt"] as const)("rejects %s without cleanup or credit",
        async (mode) => {
            const result = await runControl(mode);
            expect(result.error).toBeInstanceOf(Error);
            expect(result.records).toEqual([]);
            expect(result.deletes).toEqual([]);
        });

    test("rejects ambiguous or wrong-workflow dispatch evidence", () => {
        const match = { verificationToken: "token", diagnosticRef: "main", dispatchedAfter: 0 };
        const run = {
            display_title: "Docker Build gate token",
            head_branch: "main",
            event: "workflow_dispatch",
            path: ".github/workflows/firefox-selection-diagnostic.yml",
            created_at: new Date(1000).toISOString(),
        };
        expect(findMatchingRun([{ ...run, path: ".github/workflows/unrelated.yml" }], match)).toBeUndefined();
        expect(() => findMatchingRun([run, { ...run }], match)).toThrow(/Ambiguous/);
    });
});
