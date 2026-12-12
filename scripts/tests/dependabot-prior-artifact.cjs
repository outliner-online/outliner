// These protocol regressions run from the existing smoke evidence contract test.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const YAML = require("yaml");
const root = path.resolve(__dirname, "../..");
const source = path.join(root, "scripts/ci/dependabot-smoke-evidence.mjs");
const preserve = path.join(root, "scripts/tests/fixtures/dependabot-evidence/prior-artifact.mjs");

function fixture(callback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "prior-artifact-"));
    const env = { ...process.env, GITHUB_RUN_ID: "100", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: "a".repeat(40) };
    const run = (script, mode, extra = {}) => spawnSync(process.execPath, [script, mode], {
        cwd: directory,
        env: { ...env, ...extra },
        encoding: "utf8",
        timeout: 2000,
    });
    const file = name => path.join(directory, name);
    fs.writeFileSync(file("dependabot-docker-selection.log"), "original artifact log\n");
    assert.equal(run(source, "prepare").status, 0);
    fs.cpSync(file("dependabot-smoke-evidence/source"), file("dependabot-smoke-evidence/downloaded"), {
        recursive: true,
    });
    const receipt = JSON.parse(fs.readFileSync(file("dependabot-smoke-evidence/source/identity.json")));
    const outcomes = Object.fromEntries(
        ["updater-smoke", "evidence-identity", "evidence-upload", "confirmed-evidence", "evidence-download",
            "evidence-verify"].map(id => [id, "success"]),
    );
    outcomes["evidence-retry"] = "skipped";
    const baseline = {
        scenario: "prior-attempt-artifact",
        phase: "retain-prior-artifact-baseline",
        runId: "100",
        runAttempt: "1",
        originalJobMustFail: false,
        selectedArtifactId: "42",
        outcomes,
        prepared: receipt,
        downloaded: receipt,
        trace: [{ kind: "updater-smoke-start", runId: "100", runAttempt: "1" }],
    };
    fs.writeFileSync(file("dependabot-evidence-fixture.json"), JSON.stringify(baseline) + "\n");
    const restoreEnv = {
        GITHUB_RUN_ATTEMPT: "2",
        PRIOR_CACHE_HIT: "true",
        PRIOR_CACHE_MATCHED_KEY: `dependabot-prior-evidence-100-attempt-1-${env.GITHUB_SHA}`,
    };
    try {
        callback({ file, run, restoreEnv });
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test("preserved artifact bytes and original ID survive restoration and fail the current-attempt verifier", () =>
    fixture(({ file, run, restoreEnv }) => {
        const originalReceipt = fs.readFileSync(file("dependabot-smoke-evidence/downloaded/identity.json"));
        const originalProof = fs.readFileSync(file("dependabot-evidence-fixture.json"));
        assert.equal(run(preserve, "preserve").status, 0);
        fs.writeFileSync(file("dependabot-docker-selection.log"), "new attempt log\n");
        assert.equal(run(source, "prepare", { GITHUB_RUN_ATTEMPT: "2" }).status, 0);
        assert.equal(run(preserve, "restore", restoreEnv).status, 0);
        assert.deepEqual(fs.readFileSync(file("dependabot-smoke-evidence/downloaded/identity.json")), originalReceipt);
        assert.deepEqual(fs.readFileSync(file("dependabot-prior-evidence/baseline.json")), originalProof);
        assert.equal(JSON.parse(originalProof).selectedArtifactId, "42");
        const verify = run(source, "verify", { GITHUB_RUN_ATTEMPT: "2" });
        assert.equal(verify.status, 1);
        assert.match(verify.stderr, /identity or downloaded log bytes do not match this run attempt/);
    }));

test("missing, partial, altered or inexact prior provenance cannot count as a successful control", () =>
    fixture(({ file, run, restoreEnv }) => {
        fs.rmSync(file("dependabot-smoke-evidence/downloaded"), { recursive: true });
        assert.equal(run(preserve, "restore", restoreEnv).status, 1);
        fs.cpSync(file("dependabot-smoke-evidence/source"), file("dependabot-smoke-evidence/downloaded"), {
            recursive: true,
        });
        assert.equal(run(preserve, "preserve").status, 0);
        fs.rmSync(file("dependabot-smoke-evidence/downloaded"), { recursive: true });
        for (const extra of [{ PRIOR_CACHE_HIT: "false" }, { PRIOR_CACHE_MATCHED_KEY: "other-key" }]) {
            assert.equal(run(preserve, "restore", { ...restoreEnv, ...extra }).status, 1);
        }
        fs.appendFileSync(file("dependabot-prior-evidence/artifact/dependabot-docker-selection.log"), "changed bytes");
        assert.equal(run(preserve, "restore", restoreEnv).status, 1);
        fs.writeFileSync(file("dependabot-prior-evidence/artifact/dependabot-docker-selection.log"),
            "original artifact log\n");
        const baselinePath = file("dependabot-prior-evidence/baseline.json");
        const baseline = JSON.parse(fs.readFileSync(baselinePath));
        delete baseline.selectedArtifactId;
        fs.writeFileSync(baselinePath, JSON.stringify(baseline));
        assert.equal(run(preserve, "restore", restoreEnv).status, 1);
        assert.equal(fs.existsSync(file("dependabot-smoke-evidence/downloaded")), false);
    }));

test("the dispatch fixture preserves only an exact run-attempt cache without changing permissions", () => {
    const workflow = YAML.parse(
        fs.readFileSync(path.join(root, ".github/workflows/dependabot-evidence-recovery-fixture.yml"), "utf8"),
    );
    const step = id => workflow.jobs.smoke.steps.find(candidate => candidate.id === id);
    const saved = step("fixture-prior-save"), restored = step("fixture-prior-restore");
    assert.equal(saved.uses, "actions/cache/save@v6");
    assert.equal(restored.uses, "actions/cache/restore@v6");
    assert.equal(saved.with.key, "dependabot-prior-evidence-${{ github.run_id }}-attempt-1-${{ github.sha }}");
    assert.equal(saved.with.key, restored.with.key);
    assert.equal(saved.with.path, restored.with.path);
    assert.equal(restored.with["fail-on-cache-miss"], true);
    assert.equal(restored.with["restore-keys"], undefined);
    assert.equal(restored.with["lookup-only"], undefined);
    assert.match(step("fixture-prior-preserve").if, /fixture-verify.outcome == 'success'/);
    assert.deepEqual(workflow.permissions, { contents: "read" });
});
