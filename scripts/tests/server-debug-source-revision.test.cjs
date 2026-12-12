const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const YAML = require("yaml");

const root = path.resolve(__dirname, "../..");
const workflow = YAML.parse(fs.readFileSync(path.join(root, ".github/workflows/ci-docker-build.yml"), "utf8"));
const diagnostic = YAML.parse(
    fs.readFileSync(path.join(root, ".github/workflows/firefox-selection-diagnostic.yml"), "utf8"),
);
const steps = workflow.jobs["server-debug-image"].steps;
const verification = steps.find((step) => step.name.startsWith("Verify immutable source revision "));

test("diagnostic source input reaches checkout and native revision verification", () => {
    assert.equal(diagnostic.jobs["server-debug-image-gate"].with["source-revision"], "${{ inputs.debug-source-sha }}");
    assert.equal(steps.find((step) => step.name === "Checkout repository").with.ref,
        "${{ inputs.source-revision || github.sha }}");
    assert.equal(verification.name, "Verify immutable source revision ${{ inputs.source-revision }}");
    assert.equal(verification.env.EXPECTED_SOURCE_SHA, "${{ inputs.source-revision }}");
    assert.equal(verification["continue-on-error"], undefined);
    assert.ok(steps.indexOf(verification) < steps.findIndex((step) => step.name === "Build server debug image"));
});

test("native revision check accepts captured A and rejects moved branch B or non-immutable input", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "debug-source-"));
    const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    const verify = (expected) => spawnSync("bash", ["-euo", "pipefail", "-c", verification.run], {
        cwd: directory,
        env: { ...process.env, EXPECTED_SOURCE_SHA: expected },
        encoding: "utf8",
        timeout: 2000,
    });
    try {
        git("init", "-q");
        git("config", "user.name", "Fixture");
        git("config", "user.email", "fixture@example.invalid");
        git("commit", "--allow-empty", "-qm", "A");
        const a = git("rev-parse", "HEAD");
        git("commit", "--allow-empty", "-qm", "B");
        const b = git("rev-parse", "HEAD");
        assert.notEqual(a, b);
        assert.equal(verify(a).status, 1);
        git("checkout", "--detach", "-q", a);
        const accepted = verify(a);
        assert.equal(accepted.status, 0, accepted.stderr);
        assert.match(accepted.stdout, new RegExp(a));
        assert.equal(verify(b).status, 1);
        assert.equal(verify("main").status, 1);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
