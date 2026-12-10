/** @feature ENV-934d0f2a
 * Verify ordinary CI's scheduling and command boundary; browser execution is
 * proved separately by the real Firefox runner regression tests.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const workflow = (name: string) => parse(fs.readFileSync(path.join(ROOT, ".github/workflows", name), "utf8"));
const firefoxProjects = [
    "firefox-selection-core-4",
    "firefox-selection-core-4b",
    "firefox-selection-new",
    "firefox-selection-basic",
];
const chromiumProjects = [
    "basic",
    "core-1",
    "core-2",
    "core-3",
    "core-4",
    "core-4b",
    "core-5",
    "core-6",
    "core-7",
    "core-8",
    "new-1",
    "new-2-1",
    "new-2-2",
    "new-3a",
    "new-3b",
    "new-4-1",
    "new-4-2",
    "new-5",
    "auth",
    "utils",
    "server",
    "yjs",
    "tables-1",
    "tables-2",
    "schedule",
    "onprem",
];

describe("ENV-934d0f2a: Firefox promotion to ordinary E2E CI", () => {
    it("schedules both engines in the same matrix without depending on Chromium success", () => {
        const ordinary = workflow("ci-test-e2e.yml");
        const job = ordinary.jobs["e2e-test"];
        expect(job.strategy.matrix.project).toEqual([...chromiumProjects, ...firefoxProjects]);
        expect(job.strategy["fail-fast"]).toBe(false);
        expect(job.needs).toBe("resolve-runtime");
        expect(job.if).toBeUndefined();
        expect(job["continue-on-error"]).toBeUndefined();
        expect(ordinary.jobs["selection-coverage"]).toBeDefined();
        const parent = workflow("ci.yml");
        expect(parent.jobs["e2e-test"].uses).toBe("./.github/workflows/ci-test-e2e.yml");
    });

    it("requires verified execution through the shared runner and preserves Chromium sharding", () => {
        const job = workflow("ci-test-e2e.yml").jobs["e2e-test"];
        const step = job.steps.find((value: { id?: string; }) => value.id === "tests");
        expect(step.if).toBeUndefined();
        expect(step["continue-on-error"]).toBeUndefined();
        expect(step.run).toContain("set -euo pipefail");
        expect(step.run).toContain('node scripts/run-firefox-selection.mjs --project="$project"');
        expect(step.run).toContain("scripts/test-onprem-client.sh");
        expect(step.run).toContain('--project=tables --shard="${BASH_REMATCH[1]}/2"');
        expect(step.run).toContain('npm run github:test:e2e -- --project="$project"');
        const setup = job.steps.find((value: { id?: string; }) => value.id === "setup");
        expect(setup.with.browser).toBe("${{ env.E2E_BROWSER }}");
    });

    it("keeps successful and failing Firefox evidence distinct across projects and attempts", () => {
        const job = workflow("ci-test-e2e.yml").jobs["e2e-test"];
        const upload = job.steps.find((value: { uses?: string; }) =>
            value.uses?.startsWith("actions/upload-artifact@")
        );
        expect(upload.if).toBe(
            "steps.tests.outputs.startup_verified == 'true' && (failure() || cancelled() || startsWith(matrix.project, 'firefox-') || startsWith(matrix.project, 'new-2-') || startsWith(matrix.project, 'new-3') || startsWith(matrix.project, 'new-4-') || startsWith(matrix.project, 'tables-') || matrix.project == 'utils')",
        );
        for (const identity of ["env.E2E_BROWSER", "matrix.project", "github.run_id", "github.run_attempt"]) {
            expect(upload.with.name).toContain(`\${{ ${identity} }}`);
        }
        for (const directory of ["job_logs/", "client/test-results/", "client/playwright-report/"]) {
            expect(upload.with.path).toContain(directory);
        }
        for (const raw of ["client/logs/", "server/logs/", "logs/", "firebase-debug.log"]) {
            expect(upload.with.path.trim().split("\n").map((value: string) => value.trim())).not.toContain(raw);
        }
        expect(job.env.E2E_EXECUTION_REPORT).toContain("${{ github.workspace }}/job_logs/");
        expect(job.env.E2E_EXPECTED_COLLECTION).toContain("${{ github.workspace }}/job_logs/");
    });

    it("bounds new-2 inside the unchanged job deadline and requires its archive", () => {
        const job = workflow("ci-test-e2e.yml").jobs["e2e-test"];
        expect(job["timeout-minutes"]).toBe(45);
        const step = job.steps.find((value: { id?: string; }) => value.id === "tests");
        expect(step.run).toContain('if [[ "$project" =~ ^new-2-([12])$ ]]; then');
        expect(step.run).toContain("python3 ../scripts/ci/run-bounded-e2e.py");
        expect(step.run).toContain("--timeout-seconds=1200 --job-budget-seconds=1320 --grace-seconds=10");
        expect(step.run).toContain('--report="${PLAYWRIGHT_JSON_OUTPUT_NAME}"');
        const upload = job.steps.find((value: { uses?: string; }) =>
            value.uses?.startsWith("actions/upload-artifact@")
        );
        expect(upload.with["if-no-files-found"]).toBe(
            "${{ (startsWith(matrix.project, 'new-2-') || startsWith(matrix.project, 'new-3') || startsWith(matrix.project, 'new-4-') || startsWith(matrix.project, 'tables-') || matrix.project == 'utils') && 'error' || 'warn' }}",
        );
    });

    it("bounds both tables shards with their original selection and retains successful evidence", () => {
        const job = workflow("ci-test-e2e.yml").jobs["e2e-test"];
        expect(job["timeout-minutes"]).toBe(45);
        const run = job.steps.find((value: { id?: string; }) => value.id === "tests").run;
        const tables = run.split('elif [[ "$project" =~ ^tables-([12])$ ]]; then')[1]
            .split("else")[0];
        expect(tables).toContain("python3 ../scripts/ci/run-bounded-e2e.py");
        expect(tables).toContain('--status="../job_logs/${project}-command-status.json"');
        expect(tables).toContain("--timeout-seconds=1200 --job-budget-seconds=1320 --grace-seconds=10");
        expect(tables).toContain('-- npm run github:test:e2e -- --project=tables --shard="${BASH_REMATCH[1]}/2"');
        expect(run.match(/python3 \.\.\/scripts\/ci\/run-bounded-e2e\.py/g)).toHaveLength(3);
        expect(run).toContain('--project=tables --shard="${BASH_REMATCH[1]}/2"');
    });

    it("bounds every startup while retaining readiness and two attempts", () => {
        const job = workflow("ci-test-e2e.yml").jobs["e2e-test"];
        const step = job.steps.find((value: { id?: string; }) => value.id === "startup");
        expect(job["timeout-minutes"]).toBe(45);
        expect(step["continue-on-error"]).toBeUndefined();
        expect(step.run).toContain("bash scripts/ci/run-e2e-startup.sh");
        expect(step.run).not.toContain('if [ "$E2E_PROJECT" = "utils" ]');
        const startup = fs.readFileSync(path.join(ROOT, "scripts/ci/run-e2e-startup.sh"), "utf8");
        expect(startup).toContain("max_attempts=2");
        expect(startup).toContain("bash scripts/ci-e2e-start.sh");
        expect(startup).toContain("--timeout-seconds=360 --job-budget-seconds=1320 --grace-seconds=10");
        expect(startup).toContain('--startup-completion="${STARTUP_PREFIX}-completed.json"');
        expect(startup).toContain("-- bash -euo pipefail -c run_startup_attempts");
        const tests = job.steps.find((value: { id?: string; }) => value.id === "tests");
        expect(tests.run).toContain("verify-startup-evidence.py --require-success");
    });

    it("preserves the optional manual diagnostic without using it as ordinary execution", () => {
        const diagnostic = workflow("firefox-selection-diagnostic.yml");
        expect(Object.keys(diagnostic.on)).toEqual(["workflow_dispatch"]);
        const job = diagnostic.jobs["firefox-selection"];
        const checkout = job.steps.find((value: { uses?: string; }) => value.uses?.startsWith("actions/checkout@"));
        expect(checkout.with.ref).toBe("${{ inputs.revision }}");
        expect(job.strategy.matrix.project).toEqual(firefoxProjects);
    });
});
