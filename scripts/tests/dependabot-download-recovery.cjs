const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const YAML = require("yaml");
const root = path.resolve(__dirname, "../..");
const workflow = YAML.parse(
    fs.readFileSync(path.join(root, ".github/workflows/ci-dependabot-docker-selection.yml"), "utf8"),
);

test("official download recovery is one same-ID attempt and cannot mask its final failure", () => {
    const steps = workflow.jobs.smoke.steps;
    const first = steps.find(step => step.id === "evidence-download");
    const wait = steps.find(step => step.id === "evidence-download-wait");
    const retry = steps.find(step => step.id === "evidence-download-retry");
    assert.equal(steps.filter(step => step.uses === "actions/download-artifact@v8").length, 2);
    assert.equal(first["continue-on-error"], true);
    assert.equal(retry["continue-on-error"], undefined);
    assert.equal(first["timeout-minutes"], 3);
    assert.equal(retry["timeout-minutes"], 3);
    assert.deepEqual(first.with, retry.with);
    assert.equal(first.with["artifact-ids"], "${{ steps.confirmed-evidence.outputs.artifact-id }}");
    assert.equal(first.with.name, undefined);
    assert.equal(first.with["github-token"], undefined);
    assert.equal(first.with["digest-mismatch"], undefined, "Keep the official fatal digest-mismatch default");
    assert.equal(wait["timeout-minutes"], 1);
    assert.equal(wait["continue-on-error"], undefined);
    assert.equal(wait.run, "sleep 30\nrm -rf -- dependabot-smoke-evidence/downloaded/\n");
    assert.equal(wait.if, "${{ !cancelled() && steps.evidence-download.outcome == 'failure' }}");
    assert.equal(retry.if, wait.if);
    assert.equal(steps.at(-1).run, "node scripts/ci/dependabot-smoke-evidence.mjs verify");
    assert.equal(workflow.jobs.smoke["timeout-minutes"], 30);
    assert.deepEqual(workflow.permissions, { contents: "read" });
});
