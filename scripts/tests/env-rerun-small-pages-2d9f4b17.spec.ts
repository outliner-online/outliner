import { expect, test } from "vitest";
import {
    assignedJob,
    failedJobsEndpoint,
    job,
    jobsEndpoint,
    jobsResponse,
    runRecovery,
    step,
} from "./helpers/rerun-starved-harness";

/** @feature ENV-2d9f4b17
 * Source: docs/dev-features/env-rerun-starved-runs-2d9f4b17.yaml
 * Exercise the shipped workflow at its GitHub API boundary.
 */
const unavailable = Array(3).fill({ status: 502, body: "Bad Gateway" });
const small = jobsEndpoint.replace("per_page=100", "per_page=10");
const successfulJobs = Array.from({ length: 10 }, (_, index) => job({ id: index + 1, conclusion: "success" }));
const page = (jobs: ReturnType<typeof job>[], total = 11) => ({ status: 200, body: { total_count: total, jobs } });
const noClassification = /never reached a runner|lost their runner|No job in run|Re-queued/;

test.each([true, false])("complete smaller pages retain the authoritative eligibility verdict (%s)", async eligible => {
    const last = eligible ? job({ id: 11 }) : assignedJob({ id: 11, steps: [step("Test", "completed", "failure")] });
    const control = await runRecovery([jobsResponse([...successfulJobs, last])]);
    const recovered = await runRecovery([...unavailable, page(successfulJobs), page([last])]);
    expect(recovered.status).toBe(control.status);
    expect(recovered.output.includes("Re-queued")).toBe(eligible);
    expect(recovered.requests).toEqual([
        ...Array(3).fill(`GET ${jobsEndpoint}`),
        `GET ${small}`,
        `GET ${small}&page=2`,
        ...(eligible ? [`POST ${failedJobsEndpoint}`] : []),
    ]);
    expect(recovered.elapsed).toBeLessThan(30_000);
});

test.each([
    ["missing page", page([])],
    ["changed total", page([job({ id: 11 })], 12)],
    ["duplicate job", page([job({ id: 1 })])],
    ["wrong run", page([job({ id: 11, run_id: 999 })])],
    ["wrong attempt", page([job({ id: 11, run_attempt: 1 })])],
    ["malformed ID", page([job({ id: "11" })])],
    ["permission denial", { status: 403 }],
])("an eligible first small page followed by %s never authorizes a rerun", async (_, second) => {
    const result = await runRecovery([...unavailable, page([job({ id: 1 }), ...successfulJobs.slice(1)]), second]);
    expect(result.status).toBe(1);
    expect(result.output).not.toMatch(noClassification);
    expect(result.requests).toEqual([
        ...Array(3).fill(`GET ${jobsEndpoint}`),
        `GET ${small}`,
        `GET ${small}&page=2`,
    ]);
});

test("the fixed request budget refuses arbitrarily long pagination", async () => {
    const reads = Array.from({ length: 33 }, (_, pageIndex) =>
        page(
            Array.from({ length: 100 }, (_, index) => job({ id: pageIndex * 100 + index + 1 })),
            3300,
        ));
    const result = await runRecovery(reads);
    expect(result.status).toBe(1);
    expect(result.output).toContain("budget exhausted");
    expect(result.output).not.toMatch(noClassification);
    expect(result.requests).toHaveLength(32);
    expect(result.calls.every(call => call.method === "GET")).toBe(true);
});

test("a native timed-out GET is bounded and can recover without retrying writes", async () => {
    const result = await runRecovery([{ ...jobsResponse(), delayMs: 31_000 }, jobsResponse()]);
    expect(result.status).toBe(0);
    expect(result.requests).toEqual([`GET ${jobsEndpoint}`, `GET ${jobsEndpoint}`, `POST ${failedJobsEndpoint}`]);
    expect(result.output).toContain("ETIMEDOUT");
    expect(result.elapsed).toBeGreaterThanOrEqual(30_000);
    expect(result.elapsed).toBeLessThan(45_000);
});
