// Preloaded by the production CLI regression. Every request terminates here.
import assert from "node:assert/strict";
import fs from "node:fs";

const mode = process.env.DISCOVERY_FIXTURE_MODE;
const scenarios = ["build-failure", "native-smoke-failure", "offline-smoke-failure"];
const runIds = [100, 51777053249, 102];
const repo = "fixture/outliner";
const workflow = "firefox-selection-diagnostic.yml";
const workflowPath = `/repos/${repo}/actions/workflows/${workflow}`;
const runPath = `/repos/${repo}/actions/runs`;
const deadline = Number(process.env.NEGATIVE_GATE_OBSERVATION_DEADLINE_MS);
let now = deadline - 50_000;
let index = -1;
let polls = 0;
let run;
const calls = [];

Date.now = () => now;
globalThis.setTimeout = (callback, milliseconds) => {
    assert.equal(milliseconds, 10_000);
    now += milliseconds;
    queueMicrotask(callback);
};

const reply = data => new Response(data === undefined ? null : JSON.stringify(data), {
    status: data === undefined ? 204 : 200,
});

globalThis.fetch = async (address, init) => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init.headers.Authorization, "Bearer local-fixture");
    assert.ok(now < deadline);
    calls.push([method, url.pathname + url.search]);
    fs.writeFileSync("calls.json", JSON.stringify(calls));

    if (url.pathname === workflowPath + "/dispatches" && method === "POST") {
        const { ref, inputs } = JSON.parse(init.body);
        const scenario = scenarios[++index];
        assert.ok(scenario);
        const token = inputs["verification-token"];
        assert.ok(token.startsWith(`51776743187-1-${scenario}-`));
        assert.equal(ref, "main");
        assert.equal(inputs.diagnostic, "server-debug-image-gate");
        assert.equal(inputs.revision, process.env.HEAD_SHA);
        assert.equal(inputs["debug-source-sha"], process.env.HEAD_SHA);
        run = {
            id: runIds[index],
            run_attempt: 1,
            head_sha: "d".repeat(40),
            head_branch: ref,
            event: "workflow_dispatch",
            path: ".github/workflows/" + workflow,
            status: "completed",
            conclusion: "failure",
            display_title: "Docker Build gate " + token,
            created_at: new Date(now).toISOString(),
        };
        polls = 0;
        return reply();
    }

    if (url.pathname === workflowPath + "/runs" && method === "GET") {
        const page = Number(url.searchParams.get("page"));
        assert.deepEqual(Object.fromEntries(url.searchParams), {
            event: "workflow_dispatch",
            branch: "main",
            created: ">=" + new Date(Date.parse(run.created_at) - 1000).toISOString(),
            per_page: "100",
            page: String(page),
        });
        if (page === 1) polls++;
        if (index === 1 && mode === "pages" && polls === 1) {
            // A candidate on page one cannot be used if page two disagrees.
            if (page === 2) return reply({ total_count: 100, workflow_runs: [] });
            const rows = Array.from({ length: 100 }, (_, offset) => ({
                ...run,
                id: 200 + offset,
                display_title: offset === 0 ? run.display_title : "unrelated",
            }));
            return reply({ total_count: 101, workflow_runs: rows });
        }
        assert.equal(page, 1);
        if (index === 1) {
            // The count advertises another row, so uniqueness is unproven
            // even though this response already exposes the exact child.
            if (mode === "persistent" || (mode !== "pages" && polls === 1)) {
                return reply({ total_count: 2, workflow_runs: [run] });
            }
            if (mode === "ambiguous") return reply({ total_count: 2, workflow_runs: [run, { ...run, id: 333 }] });
            if (mode === "foreign") {
                return reply({
                    total_count: 1,
                    workflow_runs: [{ ...run, display_title: "Docker Build gate foreign" }],
                });
            }
        }
        return reply({ total_count: 1, workflow_runs: [run] });
    }

    const child = `${runPath}/${run.id}`;
    const attempt = child + "/attempts/1";
    if (url.pathname === attempt && method === "GET") return reply(run);
    if (url.pathname + url.search === attempt + "/jobs?per_page=100" && method === "GET") {
        const steps = [
            ["Checkout repository", "success"],
            ["Verify immutable source revision " + process.env.HEAD_SHA, "success"],
            ["Set up Docker Buildx", "success"],
            ["Build server debug image", index === 0 ? "failure" : "success"],
            ["Export server debug image cache", index === 0 ? "skipped" : "success"],
            ["Report incomplete server debug image cache export", "skipped"],
            ["Verify native modules load in the built image", ["skipped", "failure", "success"][index]],
            ["Verify both SQLite bindings and SQL engines in the debug image",
                ["skipped", "success", "failure"][index]],
            ["Verify controlled server debug-image outcome", "success"],
            ["Upload server debug-image control evidence",
                index === 1 && mode === "unverifiable" ? "failure" : "success"],
        ];
        return reply({
            total_count: 1,
            jobs: [{
                id: index === 1 ? 160067532885 : 900 + index,
                run_id: run.id,
                run_attempt: 1,
                head_sha: run.head_sha,
                name: `Build server debug image (${scenarios[index]})`,
                status: "completed",
                conclusion: "failure",
                steps: steps.map(([name, conclusion]) => ({ name, conclusion })),
            }],
        });
    }
    if (url.pathname === child && method === "DELETE") {
        const evidence = JSON.parse(fs.readFileSync("job_logs/server-debug-image-negative-gates.json", "utf8"));
        assert.deepEqual(evidence.map(entry => entry.runId), runIds.slice(0, index + 1));
        return reply();
    }
    throw new Error(`Unexpected fixture request: ${method} ${url}`);
};
