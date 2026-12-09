/** @feature ENV-5997c1a0 */
import { describe, expect, it } from "vitest";
import { collectNew4ShardOutcomes } from "../ci/collect-new4-shard-outcomes.mjs";

const payloadResponse = (payload: unknown, interrupted = false) => ({
    ok: true,
    status: 200,
    text: interrupted ? async () => Promise.reject(new TypeError("terminated")) : async () => JSON.stringify(payload),
});
const target = (index: number, id: number, conclusion = "success") => ({
    id,
    name: `e2e-test / e2e-test (new-4-${index})`,
    started_at: "2026-12-08T10:01:00Z",
    conclusion,
});
const run = { run_started_at: "2026-12-08T10:00:00Z" };

async function collect(fetchImpl: (url: string) => Promise<unknown>) {
    return collectNew4ShardOutcomes("outliner-online/outliner", "6106", 1, "token", fetchImpl);
}

describe("ENV-5997c1a0: interrupted and complete exact-attempt reads", () => {
    it("retries rejected workflow fetches and interrupted jobs bodies at identical URLs", async () => {
        const calls: string[] = [];
        let runReads = 0;
        let jobReads = 0;
        const outcomes = await collect(async url => {
            calls.push(url);
            if (!url.includes("/jobs")) {
                if (runReads++ === 0) throw new TypeError("socket reset");
                return payloadResponse(run);
            }
            return payloadResponse({ total_count: 2, jobs: [target(1, 11), target(2, 22)] }, jobReads++ === 0);
        });
        expect(calls[0]).toBe(calls[1]);
        expect(calls[2]).toBe(calls[3]);
        expect(outcomes.shards).toEqual({
            1: { attempt: 1, conclusion: "success", jobId: 11 },
            2: { attempt: 1, conclusion: "success", jobId: 22 },
        });
    });

    it("exhausts three interrupted workflow reads without a fourth request", async () => {
        let reads = 0;
        await expect(collect(async () => {
            reads++;
            throw new TypeError("socket reset");
        })).rejects.toThrow("interrupted read budget exhausted");
        expect(reads).toBe(3);
    });

    it("collects a target on a complete later page and retries that page independently", async () => {
        const calls: string[] = [];
        let secondPageReads = 0;
        const filler = Array.from({ length: 99 }, (_, index) => ({
            id: 1000 + index,
            name: `unrelated-${index}`,
            started_at: "2026-12-08T10:01:00Z",
            conclusion: "success",
        }));
        const outcomes = await collect(async url => {
            calls.push(url);
            if (!url.includes("/jobs")) return payloadResponse(run);
            if (!url.includes("page=2")) return payloadResponse({ total_count: 101, jobs: [target(1, 11), ...filler] });
            return payloadResponse({ total_count: 101, jobs: [target(2, 22)] }, secondPageReads++ === 0);
        });
        expect(calls.filter(url => url.includes("page=2"))).toHaveLength(2);
        expect(outcomes.shards[2]).toEqual({ attempt: 1, conclusion: "success", jobId: 22 });
    });

    it("rejects a repeated non-target native job ID across pages", async () => {
        const filler = Array.from({ length: 98 }, (_, index) => ({
            id: 1000 + index,
            name: `unrelated-${index}`,
            started_at: "2026-12-08T10:01:00Z",
            conclusion: "success",
        }));
        await expect(collect(async url => {
            if (!url.includes("/jobs")) return payloadResponse(run);
            if (!url.includes("page=2")) {
                return payloadResponse({ total_count: 101, jobs: [target(1, 11), target(2, 22), ...filler] });
            }
            return payloadResponse({ total_count: 101, jobs: [{ ...filler[0] }] });
        })).rejects.toThrow("contains duplicate job ID 1000");
    });

    it("rejects an invalid native job ID on a non-target job", async () => {
        await expect(collect(async url =>
            payloadResponse(url.includes("/jobs")
                ? {
                    total_count: 3,
                    jobs: [
                        target(1, 11),
                        target(2, 22),
                        { id: 0, name: "unrelated", started_at: "2026-12-08T10:01:00Z", conclusion: "success" },
                    ],
                }
                : run)
        )).rejects.toThrow("contains an invalid job ID");
    });

    it.each([
        [{ jobs: [] }, "invalid"],
        [{ total_count: 2, jobs: [target(1, 11)] }, "incomplete"],
    ])("rejects incomplete or invalid jobs evidence", async (jobsPayload, message) => {
        await expect(collect(async url => payloadResponse(url.includes("/jobs") ? jobsPayload : run))).rejects.toThrow(
            message,
        );
    });

    it("does not retry a successfully read malformed JSON body", async () => {
        let jobReads = 0;
        await expect(collect(async url => {
            if (!url.includes("/jobs")) return payloadResponse(run);
            jobReads++;
            return { ok: true, status: 200, text: async () => "{" };
        })).rejects.toThrow("malformed JSON");
        expect(jobReads).toBe(1);
    });
});
