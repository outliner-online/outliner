/** @feature ENV-d8ac2714 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { dispatchGithub, resolveContext, runGuards, startFake } from "./helpers/corrected-head-ci";
import { commitAll, type Fixture, git, makeTmp, prEvent, repoRoot } from "./helpers/playwright-sync-fixture";
import {
    callInputs,
    callOutputs,
    condition,
    type Context,
    interpolate,
    loadWorkflow,
} from "./helpers/workflow-harness";

// Full name/status diff of dc6ed802..3179736a (#6198). Rebuild both trees even
// in shallow CI checkouts. The selector consumes paths, never blob contents.
const workflow = ".github/workflows/native-ime-regression.yml";
const ime = "scripts/native-ime-regression/";
const modified = [workflow, ...["check-selection", "identity", "regression"].map(n => ime + "ubuntu/" + n + ".py")];
const added = [ime + "linux-checkout.test.mjs",
    ...["evidence", "panel", "test_evidence", "test_panel"].map(n => ime + "ubuntu/" + n + ".py")];
const fixturePath = "scripts/tests/fixtures/direct-runner-os/groups.json";
const temporary: string[] = [];
afterEach(() => {
    for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function trees(changes: Record<string, string | undefined>): Fixture {
    const tmp = makeTmp();
    temporary.push(tmp);
    const seed = path.join(tmp, "source");
    const branch = "topic";
    git(tmp, tmp, "init", "-q", seed);
    const files = Object.fromEntries([...modified, fixturePath].map(file => [file, "original"]));
    for (
        const script of ["github-rest.mjs", "resolve-pr-context.mjs", "pr-guards.sh", "select-ci-infrastructure.mjs"]
    ) {
        const file = "scripts/ci/" + script;
        files[file] = fs.readFileSync(path.join(repoRoot, file), "utf8");
    }
    const base = commitAll(tmp, seed, "base", files);
    git(tmp, seed, "checkout", "-qb", branch);
    const H = commitAll(tmp, seed, "source", changes);
    git(tmp, seed, "checkout", "-q", "--detach", "main");
    git(tmp, seed, "merge", "--no-ff", "-qm", "tested merge", branch);
    const merge = git(tmp, seed, "rev-parse", "HEAD");
    return { tmp, remote: path.join(seed, ".git"), seed, branch, prNumber: 6198, base, H, merge };
}

const success = { failed: false, cancelled: false };
const infra = loadWorkflow("ci-infrastructure.yml");
const ci = loadWorkflow("ci.yml");
const acquisition = "direct-runner-os-regression";

async function verify(fx: Fixture, github: Context, expected: boolean, other = true) {
    const cwd = path.join(fx.tmp, String(github.event_name));
    git(fx.tmp, fx.tmp, "clone", "-q", "--no-checkout", fx.seed, cwd);
    git(fx.tmp, cwd, "checkout", "-q", "--detach", github.event_name === "pull_request" ? fx.merge : fx.H);
    const { job } = await resolveContext(fx, github, cwd);
    expect(job.failed).toBe(false);
    const guards = await runGuards(fx, github, job, cwd);
    expect(guards.failed, guards.steps.map(s => s.output).join("")).toBe(false);
    const outputs = callOutputs("ci-pr-guards.yml", { context: job, "pr-guards": guards });
    expect(outputs).toMatchObject({
        trigger: github.event_name === "pull_request" ? "pull_request" : "handoff",
        run_ci_infrastructure: String(other),
        run_acquisition: String(expected),
    });
    const ctx = { github, needs: { "pr-guards": { outputs }, format: { outputs: { changes_pushed: "false" } } } };
    const called = condition(ci.jobs["ci-infrastructure"].if, ctx, success);
    const inputs = callInputs("ci.yml", "ci-infrastructure", ctx);
    const scheduled = (id: string) => called && condition(infra.jobs[id].if, { github, inputs }, success);
    expect(scheduled(acquisition)).toBe(expected);
    for (
        const id of ["artifact-roundtrip", "runner-recovery", "dependabot-docker-selection",
            "direct-runner-os-provisioning-failure", "direct-runner-os-provisioning-deadline",
            "direct-runner-os-preparation-deadline"]
    ) {
        expect(scheduled(id), id).toBe(other);
    }
    expect(scheduled("docker-infrastructure")).toBe(false);
    expect(interpolate(ci.jobs["docker-build"].with["debug-verification-scenario"], ctx)).toBe(
        other ? "suite" : "normal",
    );
}

test("#6198 keeps Native IME and infrastructure coverage without acquisition", async () => {
    const fx = trees(Object.fromEntries([...modified, ...added].map(file => [file, "changed"])));
    const paths = git(fx.tmp, fx.seed, "diff", "--name-only", fx.base, fx.merge).split("\n");
    expect(paths).toEqual([...modified, ...added].sort());
    const native = loadWorkflow("native-ime-regression.yml");
    expect(paths.some(file => native.on.pull_request.paths.some((pattern: string) => path.matchesGlob(file, pattern))))
        .toBe(true);
    expect(native.jobs["ubuntu-firefox-fcitx5-direct"].needs).toBe("select-ubuntu-revision");
    expect(native.jobs["ubuntu-firefox-fcitx5-image"].needs).toEqual(["select-ubuntu-revision", "resolve-native-ime"]);
    await verify(fx, prEvent(fx), false);
});

test("a Native IME harness change alone leaves both infrastructure decisions off", async () => {
    const fx = trees({ [ime + "ubuntu/regression.py"]: "consumer" });
    await verify(fx, prEvent(fx), false, false);
});

test.each([["scripts/common-functions.sh", true], ["scripts/tsconfig.json", false]] as const)(
    "producer %s selects acquisition with independent controls",
    async (file, other) => {
        const fx = trees({ [file]: "changed" });
        await verify(fx, prEvent(fx), true, other);
    },
);

test.each([true, false])("corrected-head selection follows fixture deletion (%s)", async deleted => {
    const fx = trees(deleted ? { [fixturePath]: undefined } : { [workflow]: "consumer" });
    await verify(fx, prEvent(fx), deleted);
    const fake = await startFake(fx);
    try {
        await verify(fx, dispatchGithub(fake, {
            head_branch: fx.branch,
            head_sha: fx.H,
            inputs: { pr_number: String(fx.prNumber), head_sha: fx.H },
        }), deleted);
    } finally {
        await fake.stop();
    }
});

test.each(["missing", "unavailable", "mismatch"])("consumer diff with %s evidence selects acquisition", async kind => {
    const fx = trees({ [workflow]: "consumer" });
    const event = prEvent(kind === "mismatch" ? fx : { ...fx, base: kind === "missing" ? "" : "1".repeat(40) }, {
        sha: kind === "mismatch" ? fx.base : fx.H,
    });
    await verify(fx, event, true);
});

test.each(["schedule", "workflow_dispatch"])("%s runs acquisition independently", event_name => {
    expect(infra.on[event_name]).toBeDefined();
    const inputs = Object.fromEntries(
        Object.entries<{ default: unknown; }>(infra.on[event_name].inputs ?? {}).map(([key, v]) => [key, v.default]),
    );
    expect(condition(infra.jobs[acquisition].if, { github: { event_name }, inputs }, success)).toBe(true);
});
