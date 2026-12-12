const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const YAML = require("yaml");

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/ci/dependabot-smoke-evidence.mjs");
const workflow = YAML.parse(
    fs.readFileSync(path.join(root, ".github/workflows/ci-dependabot-docker-selection.yml"), "utf8"),
);
const steps = workflow.jobs.smoke.steps;
const step = (id) => steps.find((candidate) => candidate.id === id);

function fixture(callback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "updater-evidence-"));
    const env = {
        ...process.env,
        GITHUB_RUN_ID: "100",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_OUTPUT: path.join(directory, "output"),
    };
    const run = (mode, extra = {}) => spawnSync(process.execPath, [script, mode], {
        cwd: directory,
        env: { ...env, ...extra },
        encoding: "utf8",
        timeout: 2000,
    });
    const copy = () =>
        fs.cpSync(path.join(directory, "dependabot-smoke-evidence/source"),
            path.join(directory, "dependabot-smoke-evidence/downloaded"), { recursive: true });
    try {
        callback({ directory, run, copy });
    } finally {
        fs.rmSync(directory, { force: true, recursive: true });
    }
}

test("native smoke is never retried or masked by bounded evidence recovery", () => {
    const uploads = steps.filter((entry) => entry.uses?.startsWith("actions/upload-artifact@"));
    assert.equal(uploads.length, 2);
    assert.equal(step("updater-smoke")["continue-on-error"], undefined);
    assert.equal(
        steps.filter((entry) => entry.run?.includes("node scripts/tests/dependabot-docker-selection-smoke.mjs")).length,
        1,
    );
    assert.equal(step("evidence-upload")["continue-on-error"], true);
    assert.equal(step("evidence-retry")["continue-on-error"], undefined);
    assert.match(step("evidence-retry").if, /evidence-upload.outcome == 'failure'/);
    assert.equal(step("evidence-retry").with.overwrite, true);
    assert.equal(uploads[0].with.name, uploads[1].with.name);
    assert.equal(uploads[0].with.path, uploads[1].with.path);
    for (const upload of uploads) {
        assert.equal(upload["timeout-minutes"], 3);
        assert.equal(upload.with["if-no-files-found"], "error");
    }
    const download = steps.find((entry) => entry.uses?.startsWith("actions/download-artifact@"));
    assert.equal(download.with["artifact-ids"], "${{ steps.confirmed-evidence.outputs.artifact-id }}");
    assert.equal(download.with.name, undefined);
    assert.equal(steps.at(-1).run, "node scripts/ci/dependabot-smoke-evidence.mjs verify");
});

test("confirmed recovery selects the same prepared log by artifact ID", () =>
    fixture(({ directory, run, copy }) => {
        const log = path.join(directory, "dependabot-docker-selection.log");
        fs.writeFileSync(log, "real updater selection results\n");
        assert.equal(run("prepare").status, 0);
        fs.writeFileSync(log, "later unrelated bytes\n");
        assert.equal(run("select", {
            INITIAL_UPLOAD_OUTCOME: "failure",
            RECOVERY_UPLOAD_OUTCOME: "success",
            RECOVERY_ARTIFACT_ID: "123",
        }).status, 0);
        assert.equal(fs.readFileSync(path.join(directory, "output"), "utf8"), "artifact-id=123\n");
        copy();
        assert.equal(run("verify").status, 0);
    }));

test("persistent or ambiguous publication failure cannot select an artifact", () => fixture(({ run }) => {
    for (const extra of [
        { INITIAL_UPLOAD_OUTCOME: "failure", RECOVERY_UPLOAD_OUTCOME: "failure", INITIAL_ARTIFACT_ID: "123" },
        { INITIAL_UPLOAD_OUTCOME: "success", INITIAL_ARTIFACT_ID: "" },
        { INITIAL_UPLOAD_OUTCOME: "failure", RECOVERY_UPLOAD_OUTCOME: "success", RECOVERY_ARTIFACT_ID: "" },
    ]) {
        const result = run("select", extra);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /publication failed/);
    }
}));

test("missing logs, prior attempts, and altered downloaded bytes remain failures", () =>
    fixture(({ directory, run, copy }) => {
        assert.equal(run("prepare").status, 1);
        fs.writeFileSync(path.join(directory, "dependabot-docker-selection.log"), "native current log\n");
        assert.equal(run("prepare").status, 0);
        copy();
        assert.equal(run("verify", { GITHUB_RUN_ATTEMPT: "3" }).status, 1);
        const downloaded = path.join(directory, "dependabot-smoke-evidence/downloaded");
        const receiptPath = path.join(downloaded, "identity.json");
        const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
        receipt.runAttempt = "1";
        fs.writeFileSync(receiptPath, JSON.stringify(receipt));
        assert.equal(run("verify").status, 1);
        copy();
        fs.writeFileSync(path.join(downloaded, "dependabot-docker-selection.log"), "wrong bytes\n");
        assert.equal(run("verify").status, 1);
    }));

test("dispatch-only timeout controls execute every shipped production step unchanged", () => {
    const fixture = YAML.parse(fs.readFileSync(
        path.join(root, ".github/workflows/dependabot-evidence-recovery-fixture.yml"),
        "utf8",
    ));
    assert.deepEqual(Object.keys(fixture.on), ["workflow_dispatch"]);
    assert.deepEqual(fixture.permissions, workflow.permissions);
    assert.equal(fixture.jobs.smoke["continue-on-error"], undefined);
    const controlled = fixture.jobs.smoke.steps.filter(entry => !entry.name?.startsWith("Fixture: "));
    for (const entry of controlled) {
        if (entry.env) {
            delete entry.env.NODE_OPTIONS;
            delete entry.env.DEPENDABOT_FIXTURE_CREATE_TIMEOUT;
            delete entry.env.DEPENDABOT_FIXTURE_SELECTED_ARTIFACT_ID;
            delete entry.env.DEPENDABOT_FIXTURE_DOWNLOAD_STAGE;
            delete entry.env.DEPENDABOT_FIXTURE_HIDE_ARTIFACT;
            if (!Object.keys(entry.env).length) delete entry.env;
        }
    }
    assert.deepEqual(controlled, steps);
    assert.equal(fs.readFileSync(path.join(root, ".github/workflows/ci-dependabot-docker-selection.yml"), "utf8")
        .includes("NODE_OPTIONS"), false, "Production must never enable the test preload");
});

require("./dependabot-prior-artifact.cjs");
require("./dependabot-download-recovery.cjs");
require("./dependabot-visibility-boundary.cjs");
require("./dependabot-visibility-oracle.cjs");
