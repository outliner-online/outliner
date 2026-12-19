/** @feature ENV-d8ac2714
 * Source: docs/dev-features/env-ci-infrastructure-selection-d8ac2714.yaml
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import YAML from "yaml";

const root = path.resolve(import.meta.dirname, "../..");
const script = path.join(root, "scripts/ci/select-ci-infrastructure.mjs");
const temporary: string[] = [];
afterEach(() => {
    for (const dir of temporary.splice(0)) fs.rmSync(dir, { force: true, recursive: true });
});

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-selection-"));
    temporary.push(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "CI test");
    git("config", "user.email", "ci@example.invalid");
    git("commit", "--allow-empty", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    const write = (file: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), "content");
    };
    const commit = () => {
        git("add", "-A");
        git("commit", "-qm", "change");
    };
    const select = (trigger: string, overrides: Record<string, string> = {}) => {
        const output = path.join(dir, ".outputs");
        fs.rmSync(output, { force: true });
        const event = path.join(dir, ".event");
        fs.writeFileSync(event, JSON.stringify({ before: base }));
        execFileSync(process.execPath, [script], {
            cwd: dir,
            env: {
                ...process.env,
                GITHUB_OUTPUT: output,
                GITHUB_EVENT_NAME: trigger === "handoff" ? "workflow_dispatch" : trigger,
                GITHUB_EVENT_PATH: event,
                CI_PR_TRIGGER: ["pull_request", "handoff"].includes(trigger) ? trigger : "none",
                GITHUB_SHA: git("rev-parse", "HEAD"),
                CI_PR_HEAD_SHA: git("rev-parse", "HEAD"),
                CI_PR_BASE_SHA: base,
                ...overrides,
            },
        });
        return fs.readFileSync(output, "utf8");
    };
    return { dir, git, base, write, commit, select };
}

test.each([
    "client/src/components/Example.svelte",
    "scripts/ci_duration_monitor.py",
    "scripts/tests/test_ci_duration_monitor_http_body.py",
])("an unrelated PR or corrected-head dispatch does not run the infrastructure suite: %s", file => {
    const f = fixture();
    f.write(file);
    f.commit();
    for (const trigger of ["pull_request", "handoff", "push"]) {
        expect(f.select(trigger)).toBe("run_ci_infrastructure=false\nrun_acquisition=false\n");
    }
    expect(f.select("workflow_dispatch")).toBe("run_ci_infrastructure=true\nrun_acquisition=true\n");
});

test.each([
    ".github/workflows/ci-test-e2e.yml",
    ".github/actions/setup-e2e-deps/action.yml",
    "scripts/setup-direct-runner-os.sh",
    "scripts/common-functions.sh",
    "scripts/ci/ubuntu_mirror_candidate.py",
    "scripts/tests/fixtures/direct-runner-os/Dockerfile",
    "scripts/tests/package-lock.json",
    "client/package-lock.json",
    ".github/actions/bounded-buildx/index.mjs",
    ".github/workflows/ci-infrastructure.yml",
    ".github/workflows/ci-pr-guards.yml",
    ".github/workflows/ci.yml",
    "scripts/ci/direct-runner-groups.py",
    "scripts/ci/mirror-browser-packages.cjs",
    "scripts/ci/run-bounded-e2e.py",
    "scripts/ci/runner-public-apt-evidence.cjs",
    "scripts/run-env-tests.sh",
    "scripts/tests/fixtures/apt-deadline/functions.sh",
    "scripts/tests/test_ubuntu_mirror_groups.py",
    "scripts/tests/env-direct-runner-os-acquisition-5921b0ad.spec.ts",
])("every related change is verified before merge: %s", file => {
    const f = fixture();
    f.write(file);
    f.commit();
    for (const trigger of ["pull_request", "handoff", "push"]) {
        expect(f.select(trigger)).toBe("run_ci_infrastructure=true\nrun_acquisition=true\n");
    }
});

test("server Docker changes retain the infrastructure suite and push behavior", () => {
    const f = fixture();
    f.write("server/Dockerfile.debug");
    f.commit();
    expect(f.select("pull_request")).toBe("run_ci_infrastructure=true\nrun_acquisition=false\n");
    expect(f.select("push")).toBe("run_ci_infrastructure=true\nrun_acquisition=true\n");
});

test("rename/deletion, late files, and unknown evidence cannot bypass verification", () => {
    const f = fixture();
    f.write("scripts/common-functions.sh");
    f.commit();
    const original = f.git("rev-parse", "HEAD");
    f.git("mv", "scripts/common-functions.sh", "unrelated.txt");
    for (let index = 0; index < 305; index++) f.write(`aaa/file-${index}`);
    f.commit();
    expect(f.select("pull_request", { CI_PR_BASE_SHA: original })).toBe(
        "run_ci_infrastructure=true\nrun_acquisition=true\n",
    );
    expect(f.select("handoff", { CI_PR_HEAD_SHA: f.base })).toBe("run_ci_infrastructure=true\nrun_acquisition=true\n");
    expect(f.select("pull_request", { CI_PR_BASE_SHA: "1".repeat(40) })).toBe(
        "run_ci_infrastructure=true\nrun_acquisition=true\n",
    );
    expect(f.select("pull_request", { CI_PR_BASE_SHA: "" })).toBe("run_ci_infrastructure=true\nrun_acquisition=true\n");
});

test("an older unrelated PR is compared against its actual merge tree, not the stale source tree", () => {
    const f = fixture();
    const branch = f.git("branch", "--show-current");
    f.git("checkout", "-qb", "topic");
    f.write("client/src/App.svelte");
    f.commit();
    const prHead = f.git("rev-parse", "HEAD");
    f.git("checkout", "-q", branch);
    f.write("scripts/common-functions.sh");
    f.commit();
    const base = f.git("rev-parse", "HEAD");
    f.git("merge", "--no-ff", "-qm", "synthetic merge", "topic");
    expect(f.select("pull_request", { CI_PR_BASE_SHA: base, CI_PR_HEAD_SHA: prHead })).toBe(
        "run_ci_infrastructure=false\nrun_acquisition=false\n",
    );
    expect(f.select("pull_request", { CI_PR_BASE_SHA: f.base, CI_PR_HEAD_SHA: prHead })).toBe(
        "run_ci_infrastructure=true\nrun_acquisition=true\n",
    );
});

test("application CI keeps native tests, while infrastructure is gated and has separate scheduled/manual entry points", () => {
    const workflow = (name: string) => YAML.parse(fs.readFileSync(path.join(root, ".github/workflows", name), "utf8"));
    const ci = workflow("ci.yml");
    const guards = workflow("ci-pr-guards.yml");
    const app = workflow("ci-test-e2e.yml");
    const infra = workflow("ci-infrastructure.yml");
    for (const id of ["unit-test", "integration-test", "server-test", "e2e-test", "firebase-rollout-contract"]) {
        expect(ci.jobs[id].if).not.toMatch(/run_ci_infrastructure|run_acquisition/);
    }
    expect(ci.jobs["ci-infrastructure"]).toMatchObject({
        needs: ["pr-guards", "format"],
        if: "needs.format.outputs.changes_pushed != 'true' && (needs.pr-guards.outputs.run_ci_infrastructure != 'false' || needs.pr-guards.outputs.run_acquisition != 'false')",
        uses: "./.github/workflows/ci-infrastructure.yml",
        with: { include_docker_suite: false },
    });
    expect(guards.on.workflow_call.outputs.run_ci_infrastructure.value).toBe(
        "${{ jobs.pr-guards.outputs.run_ci_infrastructure }}",
    );
    expect(guards.jobs["pr-guards"].steps.at(-2)).toMatchObject({
        uses: "actions/checkout@v7",
        if: "needs.context.outputs.trigger == 'pull_request'",
        with: { ref: "${{ github.sha }}", "fetch-depth": 0 },
    });
    expect(guards.jobs["pr-guards"].steps.at(-1).run).toBe("node scripts/ci/select-ci-infrastructure.mjs");
    expect(Object.keys(app.jobs).sort()).toEqual([
        "e2e-test",
        "new-2-complete",
        "new-3-complete",
        "new-4-complete",
        "resolve-runtime",
        "selection-coverage",
    ]);
    // Resolving the existing good image is app setup, not an infrastructure
    // build. Keep both ordinary E2E entrypoints on this read-only download path.
    const resolver = app.jobs["resolve-runtime"];
    expect(resolver.permissions).toEqual({ contents: "read", packages: "read" });
    expect(resolver.outputs).toEqual({
        image: "${{ steps.runtime.outputs.image }}",
        resolution: "${{ steps.runtime.outputs.resolution }}",
    });
    expect(resolver.steps).toEqual([
        { uses: "actions/checkout@v7", with: { "persist-credentials": false } },
        {
            name: "Resolve authenticated last-known-good digest",
            id: "runtime",
            env: { GH_TOKEN: "${{ github.token }}" },
            run: "python3 scripts/ci/e2e-runtime-registry.py resolve",
        },
    ]);
    expect(resolver.if).toBeUndefined();
    expect(resolver["continue-on-error"]).toBeUndefined();
    expect(resolver.container).toBeUndefined();
    expect(resolver.strategy).toBeUndefined();
    expect(JSON.stringify(resolver)).not.toMatch(/build-push-action|docker build|apt-get|npm install|\bpromote\b/);
    expect(app.jobs["e2e-test"].needs).toBe("resolve-runtime");
    expect(app.jobs["e2e-test"].container.image).toBe("${{ needs.resolve-runtime.outputs.image }}");
    for (const id of [
        "direct-runner-os-regression",
        "direct-runner-os-provisioning-failure",
        "direct-runner-os-provisioning-deadline",
        "direct-runner-os-preparation-deadline",
        "artifact-roundtrip",
        "runner-recovery",
        "dependabot-docker-selection",
    ]) {
        expect(infra.jobs[id]).toBeDefined();
        expect(infra.jobs[id].if).toBe(
            id === "direct-runner-os-regression"
                ? "inputs.run_acquisition != 'false'"
                : "inputs.run_ci_infrastructure != 'false'",
        );
        expect(infra.jobs[id]["continue-on-error"]).toBeUndefined();
    }
    expect(infra.on.schedule).toEqual([{ cron: "17 18 * * *" }]);
    expect(infra.on.workflow_dispatch.inputs.include_docker_suite.default).toBe(true);
    expect(infra.jobs["docker-infrastructure"].with["debug-verification-scenario"]).toBe("suite");
    expect(ci.jobs["docker-build"].with["debug-verification-scenario"]).toBe(
        "${{ needs.pr-guards.outputs.run_ci_infrastructure != 'false' && 'suite' || 'normal' }}",
    );
});
