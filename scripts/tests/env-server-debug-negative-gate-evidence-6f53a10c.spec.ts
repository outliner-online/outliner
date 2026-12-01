import { describe, expect, test } from "vitest";
import {
    findMatchingRun,
    negativeGateEvidenceRecord,
    verifyNegativeGateEvidence,
} from "../ci/verify-server-debug-image-negative-gates.mjs";

/** @feature ENV-6f53a10c
 *  Title: Bounded optional server debug cache export
 *  Source: docs/dev-features/cic-server-debug-cache-export-bounded-6f53a10c.yaml
 */

const names = {
    build: "Build server debug image",
    cache: "Export server debug image cache",
    diagnostic: "Report incomplete server debug image cache export",
    native: "Verify native modules load in the built image",
    offline: "Verify both SQLite bindings and SQL engines in the debug image",
    oracle: "Verify controlled server debug-image outcome",
    upload: "Upload server debug-image control evidence",
};

function evidence(scenario: string) {
    const conclusions: Record<string, string> = {
        "Checkout repository": "success",
        "Set up Docker Buildx": "success",
        [names.build]: scenario === "build-failure" ? "failure" : "success",
        [names.cache]: scenario === "build-failure" ? "skipped" : "success",
        [names.diagnostic]: "skipped",
        [names.native]: scenario === "build-failure"
            ? "skipped"
            : scenario === "native-smoke-failure"
            ? "failure"
            : "success",
        [names.offline]: scenario === "build-failure"
            ? "skipped"
            : scenario === "offline-smoke-failure"
            ? "failure"
            : "success",
        [names.oracle]: "success",
        [names.upload]: "success",
    };
    return {
        run: { conclusion: "failure" },
        jobs: [{
            name: `Build server debug image (${scenario})`,
            conclusion: "failure",
            steps: Object.entries(conclusions).map(([name, conclusion]) => ({ name, conclusion })),
        }],
    };
}

function setStep(jobs: ReturnType<typeof evidence>["jobs"], name: string, conclusion: string) {
    jobs[0].steps.find((step) => step.name === name)!.conclusion = conclusion;
}

describe("unmasked server debug-image gate evidence", () => {
    test.each(["build-failure", "native-smoke-failure", "offline-smoke-failure"])(
        "accepts the intended %s native failure with a successful oracle",
        (scenario) => {
            const { run, jobs } = evidence(scenario);
            expect(() => verifyNegativeGateEvidence(scenario, run, jobs)).not.toThrow();
        },
    );

    test("accepts the native job name returned through the diagnostic reusable-workflow caller", () => {
        const { run, jobs } = evidence("build-failure");
        jobs[0].name = `run-debug-gate / ${jobs[0].name}`;
        expect(() => verifyNegativeGateEvidence("build-failure", run, jobs)).not.toThrow();
    });

    test("retains the native run, job, and step conclusions as parent evidence", () => {
        const { run, jobs } = evidence("native-smoke-failure");
        Object.assign(run, { id: 123, run_attempt: 2, head_sha: "abc" });
        Object.assign(jobs[0], { id: 456 });
        const record = negativeGateEvidenceRecord("native-smoke-failure", run, jobs);
        expect(record).toMatchObject({
            scenario: "native-smoke-failure",
            runId: 123,
            runAttempt: 2,
            headSha: "abc",
            workflowConclusion: "failure",
            job: {
                id: 456,
                conclusion: "failure",
                steps: {
                    [names.build]: "success",
                    [names.native]: "failure",
                    [names.offline]: "success",
                    [names.oracle]: "success",
                },
            },
        });
    });

    test("rejects a wrong failure even when the workflow and native job are red", () => {
        const { run, jobs } = evidence("native-smoke-failure");
        setStep(jobs, names.native, "success");
        setStep(jobs, names.upload, "failure");
        expect(() => verifyNegativeGateEvidence("native-smoke-failure", run, jobs)).toThrow(
            /Upload server debug-image control evidence concluded failure, expected success/,
        );
    });

    test("rejects a failed scenario oracle and incorrect sibling outcome", () => {
        const { run, jobs } = evidence("offline-smoke-failure");
        setStep(jobs, names.oracle, "failure");
        expect(() => verifyNegativeGateEvidence("offline-smoke-failure", run, jobs)).toThrow(
            /Verify controlled server debug-image outcome concluded failure, expected success/,
        );

        setStep(jobs, names.oracle, "success");
        setStep(jobs, names.native, "failure");
        expect(() => verifyNegativeGateEvidence("offline-smoke-failure", run, jobs)).toThrow(
            /Verify native modules load in the built image concluded failure, expected success/,
        );
    });

    test.each(["native-smoke-failure", "offline-smoke-failure"])(
        "accepts a masked optional cache failure alongside the intended %s",
        (scenario) => {
            const { run, jobs } = evidence(scenario);
            // GitHub's Jobs API masks the continue-on-error export failure as
            // success; the successful diagnostic preserves the raw outcome.
            setStep(jobs, names.cache, "success");
            setStep(jobs, names.diagnostic, "success");
            expect(() => verifyNegativeGateEvidence(scenario, run, jobs)).not.toThrow();
        },
    );

    test.each([
        ["cancelled", "success"],
        ["skipped", "success"],
        ["success", "failure"],
        ["success", "cancelled"],
    ])("rejects cache %s with diagnostic %s", (cache, diagnostic) => {
        const { run, jobs } = evidence("native-smoke-failure");
        setStep(jobs, names.cache, cache);
        setStep(jobs, names.diagnostic, diagnostic);
        expect(() => verifyNegativeGateEvidence("native-smoke-failure", run, jobs)).toThrow(
            new RegExp(`cache ${cache} and diagnostic ${diagnostic} are inconsistent`),
        );
    });

    test("matches only the exact head and newly dispatched unique attempt", () => {
        const match = { verificationToken: "44-2-build-failure-nonce", headSha: "new", dispatchedAfter: 2_000 };
        const oldAttempt = {
            display_title: "Docker Build gate 44-2-build-failure-nonce",
            head_sha: "new",
            created_at: new Date(1_000).toISOString(),
        };
        const wrongHead = { ...oldAttempt, head_sha: "old", created_at: new Date(3_000).toISOString() };
        const current = { ...oldAttempt, created_at: new Date(3_000).toISOString() };
        expect(findMatchingRun([oldAttempt, wrongHead], match)).toBeUndefined();
        expect(findMatchingRun([oldAttempt, wrongHead, current], match)).toBe(current);
    });
});
