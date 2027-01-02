import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { paths } from "./verify-served-revision-fixture.mjs";

const workflow = readFileSync(".github/workflows/native-ime-regression.yml", "utf8");
const revision = workflow.split("  select-ubuntu-revision:")[1].split("\n  resolve-native-ime:")[0];
const select = revision.split("\n      - ").find(step => step.includes("id: revision"));
const steps = readFileSync(".github/actions/native-ime-ubuntu/action.yml", "utf8").split("\n  - ");
const record = steps.find(step => step.startsWith("name: Record execution identity"));
const verify = steps.find(step => step.startsWith("name: Verify the served application revision"));
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const other = "a".repeat(40);
const same = { HEAD_REPOSITORY: "org/project", HEAD_FORK: "false", PR_HEAD: head, GITHUB_SHA: other };
const fork = { HEAD_REPOSITORY: "user/project", HEAD_FORK: "true", PR_HEAD: other, GITHUB_SHA: head };

function run(t, event) {
    const dir = mkdtempSync(join(tmpdir(), "linux-checkout-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const env = {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: "org/project",
        GITHUB_OUTPUT: join(dir, "output"),
        EVENT: "pull_request",
        GITHUB_WORKSPACE: join(dir, "runner-host-workspace"),
        GITHUB_ENV: join(dir, "github-env"),
        GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
        IME_MODE: "direct",
        IME_RUN_IDENTITY: "123-1",
        EXPECTED_HEAD: event.PR_HEAD,
        ...event,
    };
    const bash = (step, cwd) => spawnSync("bash", ["-ec", step.split("run: |\n")[1]], { env, cwd });
    const selected = bash(select);
    if (selected.status !== 0) return { selected };
    const ref = readFileSync(env.GITHUB_OUTPUT, "utf8").trim().slice("ref=".length);
    env.EXPECTED_HEAD = ref;
    const checkout = join(dir, "checkout");
    execFileSync("bash", ["scripts/ci/prepare-native-ime-probe-checkout.sh", checkout]);
    const artifacts = join(realpathSync(checkout), "job_logs", "native-ime-regression", "ubuntu");
    const recorded = bash(record, checkout);
    assert.equal(readFileSync(env.GITHUB_ENV, "utf8"), `IME_ARTIFACTS=${artifacts}\n`);
    return { selected, ref, recorded, dir: artifacts };
}

test("Linux fork checkout verifies served merge bytes at the recorded revision", async t => {
    for (const job of ["ubuntu-firefox-fcitx5-direct", "ubuntu-firefox-fcitx5-image"]) {
        const checkout = workflow.split(`  ${job}:\n`)[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0];
        assert.ok(checkout.includes("EXPECTED_HEAD: ${{ needs.select-ubuntu-revision.outputs.sha }}"));
        assert.ok(checkout.includes("ref: ${{ env.EXPECTED_HEAD }}"));
    }
    const { ref, recorded, dir } = run(t, fork);
    assert.equal(ref, head);
    assert.equal(recorded.status, 0);
    assert.equal(readFileSync(join(dir, "checkout-sha.txt"), "utf8").trim(), head);
    const server = createServer((req, res) => {
        const path = "client" + req.url.split("?")[0];
        assert.ok(paths.includes(path));
        res.end(`export default ${JSON.stringify(readFileSync(path, "utf8"))};\n`);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const command = verify.split("run: ")[1].replace(":7090", ":" + server.address().port);
    await promisify(execFile)("bash", ["-ec", command], { env: { PATH: process.env.PATH, IME_ARTIFACTS: dir } });
    const identity = JSON.parse(readFileSync(join(dir, "application-identity.json"), "utf8"));
    assert.equal(identity.verified, true);
    assert.equal(identity.sha, head);
});

test("Linux same-repository checkout requires the standalone candidate", t => {
    const { ref, recorded } = run(t, same);
    assert.equal(ref, head);
    assert.equal(recorded.status, 0);
    assert.equal(run(t, { ...same, PR_HEAD: other, GITHUB_SHA: head }).recorded.status, 1);
    assert.equal(run(t, { ...fork, GITHUB_SHA: "b".repeat(40) }).recorded.status, 1);
});

test("Linux rejects malformed or inconsistent pull request provenance", t => {
    for (const event of [same, fork]) {
        const invalidFields = [
            { PR_HEAD: "" },
            { PR_HEAD: head + "\nref=main" },
            { EXPECTED_HEAD: "b".repeat(40) },
            { HEAD_REPOSITORY: "" },
            { HEAD_FORK: event.HEAD_FORK === "true" ? "false" : "true" },
        ];
        for (const invalid of invalidFields) {
            assert.equal(run(t, { ...event, ...invalid }).selected.status, 1);
        }
    }
    for (const GITHUB_SHA of ["main", fork.PR_HEAD]) {
        assert.equal(run(t, { ...fork, GITHUB_SHA }).selected.status, 1);
    }
});
