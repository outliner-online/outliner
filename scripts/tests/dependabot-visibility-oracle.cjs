// Protocol tests of the native oracle; these records are not native acceptance evidence.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { hideSelectedArtifact, listPath } = require("./fixtures/dependabot-evidence/visibility.cjs");
const root = path.resolve(__dirname, "../..");
const prepare = path.join(root, "scripts/ci/dependabot-smoke-evidence.mjs");
const oracle = path.join(root, "scripts/tests/fixtures/dependabot-evidence/control.mjs");

function fixture(scenario, callback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "visibility-oracle-"));
    const identity = { runId: "900", runAttempt: "1" };
    const env = { ...process.env, GITHUB_RUN_ID: "900", GITHUB_RUN_ATTEMPT: "1" };
    const run = (file, mode, extra = {}) => spawnSync(process.execPath, [file, mode], {
        cwd: directory,
        env: { ...env, ...extra },
        encoding: "utf8",
        timeout: 3000,
    });
    fs.writeFileSync(path.join(directory, "dependabot-docker-selection.log"), "current immutable log\n");
    assert.equal(run(prepare, "prepare").status, 0);
    const persistent = scenario === "persistent-visibility";
    if (!persistent) {
        fs.cpSync(path.join(directory, "dependabot-smoke-evidence/source"),
            path.join(directory, "dependabot-smoke-evidence/downloaded"), { recursive: true });
    }
    assert.equal(run(prepare, "verify").status, persistent ? 1 : 0);
    const outcomes = Object.fromEntries([
        ["updater-smoke", scenario === "failed-updater" ? "failure" : "success"],
        ["evidence-identity", "success"],
        ["evidence-upload", "success"],
        ["evidence-retry", "skipped"],
        ["confirmed-evidence", "success"],
        ["evidence-download", "failure"],
        ["evidence-download-wait", "success"],
        ["evidence-download-retry", persistent ? "failure" : "success"],
        ["evidence-verify", persistent ? "failure" : "success"],
    ].map(([id, outcome]) => [id, { outcome }]));
    outcomes["confirmed-evidence"].outputs = { "artifact-id": "42" };
    const hidden = hideSelectedArtifact(Buffer.from(JSON.stringify({ artifacts: [{ databaseId: "42" }] })), "42");
    const rows = [
        { kind: "updater-smoke-start", pid: 10 },
        { kind: "artifact-upload-start", stage: "initial", pid: 20 },
        { kind: "artifact-download-start", stage: "initial", selectedArtifactId: "42", pid: 30 },
    ];
    const marker = (stage, pid) => ({
        kind: "artifact-list-selected-id-hidden",
        stage,
        pid,
        path: listPath,
        statusCode: 200,
        ...hidden.observation,
    });
    if (scenario !== "failed-updater") rows.push(marker("initial", 30));
    rows.push({ kind: "artifact-download-start", stage: "recovery", selectedArtifactId: "42", pid: 31 });
    if (persistent) rows.push(marker("recovery", 31));
    const trace = rows.map(row => ({ ...identity, ...row }));
    const proof = path.join(directory, "dependabot-evidence-fixture.json");
    const verify = (changed = trace, changedOutcomes = outcomes) => {
        fs.rmSync(proof, { force: true });
        const tracePath = path.join(directory, "trace.jsonl");
        fs.writeFileSync(tracePath, changed.map(row => JSON.stringify(row)).join("\n") + "\n");
        return run(oracle, "verify", {
            FIXTURE_SCENARIO: scenario,
            FIXTURE_OUTCOMES: JSON.stringify(changedOutcomes),
            DEPENDABOT_EVIDENCE_FIXTURE_TRACE: tracePath,
        });
    };
    try {
        callback({ directory, trace, outcomes, proof, verify });
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test("visibility oracle requires actual hiding witnesses and exact official invocation counts", () => {
    for (const scenario of ["transient-visibility", "persistent-visibility"]) {
        fixture(scenario, ({ trace, proof, verify }) => {
            assert.equal(verify().status, 0);
            assert.equal(JSON.parse(fs.readFileSync(proof)).originalJobMustFail, scenario === "persistent-visibility");
            const marker = trace.findIndex(row => row.kind === "artifact-list-selected-id-hidden");
            for (const change of [
                rows => rows.splice(marker, 1),
                rows => {
                    rows[marker].removedCount = 0;
                },
                rows => {
                    rows[marker].selectedArtifactId = "43";
                },
                rows => {
                    rows[marker].statusCode = 503;
                },
                rows => {
                    rows[marker].path = "/unrelated";
                },
                rows => {
                    rows[marker].runAttempt = "2";
                },
                rows => rows.push({ ...rows[marker] }),
                rows => rows.push({ ...rows[0] }),
                rows => rows.push({ ...rows[marker], kind: "artifact-list-inconclusive" }),
                rows => rows.splice(rows.findIndex(row => row.kind === "artifact-download-start"), 1),
            ]) {
                const changed = structuredClone(trace);
                change(changed);
                assert.equal(verify(changed).status, 1);
                assert.equal(fs.existsSync(proof), false, "Inconclusive controls cannot retain a passing proof");
            }
        });
    }
});

test("recovery cannot mask a failed updater or credit failed downloads with residual bytes", () => {
    fixture("failed-updater", ({ proof, verify }) => {
        assert.equal(verify().status, 0);
        assert.equal(JSON.parse(fs.readFileSync(proof)).originalJobMustFail, true);
    });
    fixture("persistent-visibility", ({ directory, verify }) => {
        fs.cpSync(path.join(directory, "dependabot-smoke-evidence/source"),
            path.join(directory, "dependabot-smoke-evidence/downloaded"), { recursive: true });
        assert.equal(verify().status, 1);
    });
    fixture("transient-visibility", ({ directory, verify }) => {
        fs.appendFileSync(path.join(directory, "dependabot-smoke-evidence/downloaded/dependabot-docker-selection.log"),
            "wrong bytes");
        assert.equal(verify().status, 1);
    });
});
