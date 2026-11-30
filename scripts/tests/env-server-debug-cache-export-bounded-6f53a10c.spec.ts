import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import YAML from "yaml";

/** @feature ENV-6f53a10c
 *  Title: Bounded optional server debug cache export
 *  Source: docs/dev-features/cic-server-debug-cache-export-bounded-6f53a10c.yaml
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = YAML.parse(fs.readFileSync(path.join(root, ".github/workflows/ci-docker-build.yml"), "utf8"));
const diagnosticWorkflow = YAML.parse(
    fs.readFileSync(path.join(root, ".github/workflows/firefox-selection-diagnostic.yml"), "utf8"),
);
const negativeGateVerifier = fs.readFileSync(
    path.join(root, "scripts/ci/verify-server-debug-image-negative-gates.mjs"),
    "utf8",
);
const job = workflow.jobs["server-debug-image"];
const evidenceJob = workflow.jobs["verify-server-debug-image-controls"];
const negativeGateJob = workflow.jobs["verify-server-debug-image-negative-gates"];
const steps = job.steps as Array<Record<string, any>>;
const step = (name: string): Record<string, any> => {
    const found = steps.find((candidate) => candidate.name === name);
    expect(found, `server-debug-image must retain ${name}`).toBeDefined();
    return found!;
};

describe("server debug image cache export", () => {
    const build = step("Build server debug image");
    const delayedEndpoint = step("Start controlled delayed cache endpoint");
    const cacheExport = step("Export server debug image cache");
    const cacheStart = step("Record server debug image cache export start");
    const cacheTiming = step("Record server debug image cache export duration");
    const stopDelayedEndpoint = step("Stop controlled delayed cache endpoint");
    const diagnostic = step("Report incomplete server debug image cache export");
    const nativeSmoke = step("Verify native modules load in the built image");
    const offlineSmoke = step("Verify both SQLite bindings and SQL engines in the debug image");
    const verifyControl = step("Verify controlled server debug-image outcome");

    test("loads the authoritative image before a bounded optional cache export", () => {
        expect(job["timeout-minutes"]).toBe(30);
        expect(build.with).toMatchObject({
            context: ".",
            push: false,
            load: true,
            tags: "yjs-ws-server:ci-debug",
            "cache-from": "type=gha,scope=server-debug-image",
        });
        expect(build.with.file).toContain("./server/Dockerfile.debug");
        expect(build.with.file).toContain("./server/controlled-missing.Dockerfile");
        expect(build["continue-on-error"]).toContain("matrix.scenario == 'build-failure'");
        expect(build.with["cache-to"]).toBeUndefined();

        expect(cacheExport).toMatchObject({
            id: "debug-cache-export",
            uses: "docker/build-push-action@v7",
            "timeout-minutes": 5,
            "continue-on-error": true,
        });
        expect(cacheExport.with).toMatchObject({
            context: ".",
            file: "./server/Dockerfile.debug",
            push: false,
            load: false,
            "cache-from": "type=gha,scope=server-debug-image",
        });
        expect(cacheExport.with["cache-to"]).toContain("type=gha,mode=max,scope=server-debug-image");
        expect(cacheExport.with["cache-to"]).toContain("type=controlled-invalid-cache");
        expect(cacheExport.with["cache-to"]).toContain("type=registry,ref=127.0.0.1:5007");
        expect(steps.indexOf(build)).toBeLessThan(steps.indexOf(cacheExport));
        expect(steps.indexOf(cacheExport)).toBeLessThan(steps.indexOf(nativeSmoke));
        expect(steps.indexOf(cacheExport)).toBeLessThan(steps.indexOf(offlineSmoke));
    });

    test("prompt errors and a real runner timeout remain visible and reach both smokes", () => {
        expect(cacheExport["continue-on-error"]).toBe(true);
        expect(cacheExport["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]);
        expect(cacheStart.run).toContain("date +%s");
        expect(cacheTiming.if).toContain("steps.debug-cache-start.outcome == 'success'");
        expect(cacheTiming.run).toContain("duration-seconds=$duration_seconds");
        expect(cacheTiming.run).toContain("bound-seconds=300");
        expect(delayedEndpoint.if).toContain("cache-timeout");
        expect(delayedEndpoint.run).toContain('listener.bind(("127.0.0.1", 5007))');
        expect(delayedEndpoint.run).toContain("RUNNER_TRACKING_ID= nohup python3");
        expect(stopDelayedEndpoint.if).toContain("cache-timeout");
        expect(stopDelayedEndpoint.run).toContain("debug-cache-delay.pid");
        expect(diagnostic.if).toContain("steps.debug-cache-export.outcome == 'failure'");
        expect(diagnostic.run).toContain("::warning::Optional server debug image cache export did not complete");
        expect(nativeSmoke.if).toContain("steps.debug-build.outcome == 'success'");
        expect(offlineSmoke.if).toContain("steps.debug-build.outcome == 'success'");
    });

    test("both required smokes use only the freshly loaded debug tag and remain blocking", () => {
        for (const smoke of [nativeSmoke, offlineSmoke]) {
            expect(smoke.run).toContain("yjs-ws-server:ci-debug");
            expect(smoke.run).not.toContain("pull");
        }
        expect(nativeSmoke["continue-on-error"]).toContain("matrix.scenario == 'native-smoke-failure'");
        expect(offlineSmoke["continue-on-error"]).toContain("matrix.scenario == 'offline-smoke-failure'");
        expect(nativeSmoke.run).toContain("better-sqlite3 binding OK");
        expect(nativeSmoke.run).toContain("firebase-admin/firestore binding OK");
        expect(offlineSmoke.run).toContain("--network none");
        expect(offlineSmoke.run).toContain("node26-committed-image-smoke.mjs");
        expect(nativeSmoke.run).toContain("docker image inspect");
        expect(offlineSmoke.run).toContain("docker image inspect");
    });

    test("controlled job-path scenarios assert every final gate and smoke image identity", () => {
        expect(workflow.on.workflow_call.inputs["debug-verification-scenario"].default).toBe("suite");
        expect(workflow.jobs["server-image"].if).toContain("inputs.debug-verification-scenario == 'suite'");
        expect(job.strategy["fail-fast"]).toBe(false);
        for (const scenario of ["normal", "cache-healthy", "cache-error", "cache-timeout"]) {
            expect(job.strategy.matrix.scenario).toContain(`\"${scenario}\"`);
        }
        for (const scenario of ["build-failure", "native-smoke-failure", "offline-smoke-failure"]) {
            expect(job.strategy.matrix.scenario).not.toContain(`\"${scenario}\"`);
        }
        expect(workflow.on.workflow_dispatch.inputs["debug-verification-scenario"].options).toEqual([
            "normal",
            "cache-healthy",
            "cache-error",
            "cache-timeout",
            "build-failure",
            "native-smoke-failure",
            "offline-smoke-failure",
        ]);
        for (const scenario of [
            "cache-healthy",
            "cache-error",
            "cache-timeout",
            "build-failure",
            "native-smoke-failure",
            "offline-smoke-failure",
        ]) {
            expect(verifyControl.run).toContain(`${scenario})`);
        }
        expect(verifyControl.if).toBe("always()");
        expect(verifyControl.run).toContain("normal|cache-error)");
        expect(verifyControl.run).toContain('test "$CACHE_OUTCOME" = success');
        expect(verifyControl.run).toContain('test "$CACHE_OUTCOME" = failure');
        expect(verifyControl.run).toContain("success:skipped|failure:success");
        expect(verifyControl.run).toContain('test "$DIAGNOSTIC_OUTCOME" = success');
        expect(verifyControl.run).toContain('test "$CACHE_DURATION_SECONDS" -lt "$CACHE_BOUND_SECONDS"');
        expect(verifyControl.run).toContain('test "$CACHE_DURATION_SECONDS" -ge "$CACHE_BOUND_SECONDS"');
        expect(verifyControl.run).toContain('test "$NATIVE_IMAGE_ID" = "$OFFLINE_IMAGE_ID"');
        expect(verifyControl.run).toContain('test "$BUILD_OUTCOME" = failure');
        expect(verifyControl.run).toContain('test "$NATIVE_OUTCOME" = failure');
        expect(verifyControl.run).toContain('test "$OFFLINE_OUTCOME" = failure');
        expect(evidenceJob.needs).toBe("server-debug-image");
        expect(evidenceJob.if).toContain("inputs.debug-verification-scenario == 'suite'");
        expect(evidenceJob.steps.at(-1).run).toContain("verify-server-debug-image-controls.mjs");
        expect(evidenceJob.steps.at(-1).env.MATRIX_RESULT).toBe("${{ needs.server-debug-image.result }}");
        expect(negativeGateJob.if).toContain("inputs.debug-verification-scenario == 'suite'");
        expect(negativeGateJob.permissions.actions).toBe("write");
        expect(negativeGateJob.steps.at(-2).run).toContain("verify-server-debug-image-negative-gates.mjs");
        expect(negativeGateJob.steps.at(-2).env).toMatchObject({
            HEAD_REF: "${{ github.event.pull_request.head.ref || github.ref_name }}",
            HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
            PARENT_RUN_ID: "${{ github.run_id }}",
            PARENT_RUN_ATTEMPT: "${{ github.run_attempt }}",
        });
        expect(negativeGateJob.steps.at(-1)).toMatchObject({
            uses: "actions/upload-artifact@v7",
            with: {
                name: "server-debug-image-negative-gates",
                path: "job_logs/server-debug-image-negative-gates.json",
                "if-no-files-found": "error",
            },
        });
        expect(negativeGateVerifier).toContain('"job_logs/server-debug-image-negative-gates.json"');
        expect(negativeGateVerifier).toContain('{ method: "DELETE" }');
        expect(diagnosticWorkflow.jobs["server-debug-image-gate"].uses).toBe(
            "./.github/workflows/ci-docker-build.yml",
        );
        expect(diagnosticWorkflow["run-name"]).toContain("Docker Build gate");
        expect(diagnosticWorkflow.jobs["server-debug-image-gate"].if).toContain("server-debug-image-gate");
        expect(diagnosticWorkflow.jobs["server-debug-image-gate"].permissions.actions).toBe("write");
        expect(diagnosticWorkflow.jobs["server-debug-image-gate"].with).toMatchObject({
            "debug-verification-scenario": "${{ inputs.debug-verification-scenario }}",
            "verification-token": "${{ inputs.verification-token }}",
        });
        expect(diagnosticWorkflow.on.workflow_dispatch.inputs.diagnostic.options).toContain("server-debug-image-gate");
        expect(diagnosticWorkflow.on.workflow_dispatch.inputs["debug-verification-scenario"].options).toEqual([
            "build-failure",
            "native-smoke-failure",
            "offline-smoke-failure",
        ]);
    });
});
