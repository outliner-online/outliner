import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { paths } from "./verify-served-revision-fixture.mjs";

const workflow = readFileSync(".github/workflows/native-ime-regression.yml", "utf8");
const steps = workflow.split("  ubuntu-firefox-fcitx5:")[1].split("\n      - ");
const select = steps.find(step => step.includes("id: revision"));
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
        GITHUB_ENV: join(dir, "env"),
        IME_ARTIFACTS: dir,
        EXPECTED_HEAD: event.PR_HEAD,
        ...event,
    };
    const bash = step => spawnSync("bash", ["-ec", step.split("run: |\n")[1]], { env });
    const selected = bash(select);
    if (selected.status !== 0) return { selected };
    const ref = readFileSync(env.GITHUB_OUTPUT, "utf8").trim().slice("ref=".length);
    assert.equal(readFileSync(env.GITHUB_ENV, "utf8"), `EXPECTED_HEAD=${ref}\n`);
    env.EXPECTED_HEAD = ref;
    return { selected, ref, recorded: bash(record), dir };
}

test("Linux fork checkout verifies served merge bytes at the recorded revision", async t => {
    assert.ok(steps[steps.indexOf(select) + 1].includes("ref: ${{ steps.revision.outputs.ref }}"));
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
