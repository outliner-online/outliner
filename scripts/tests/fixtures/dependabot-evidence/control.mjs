import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { parse, stringify } from "yaml";
import { priorCacheKey, verifyPreservedPriorArtifact } from "./prior-artifact.mjs";

const mode = process.argv[2];
if (mode === "fail-updater") {
    const filename = ".github/dependabot.yml";
    const configuration = parse(fs.readFileSync(filename, "utf8"));
    const docker = configuration.updates.filter(update => update["package-ecosystem"] === "docker");
    assert.equal(docker.length, 1);
    // The shipped updater assertions must reject this deliberately wrong input.
    docker[0].ignore = [{ "dependency-name": "*" }];
    fs.writeFileSync(filename, stringify(configuration));
} else if (mode === "missing-log") {
    fs.unlinkSync("dependabot-docker-selection.log");
} else if (mode === "discard-current-download") {
    fs.rmSync("dependabot-smoke-evidence/downloaded", { recursive: true });
} else if (mode === "verify") {
    const scenario = process.env.FIXTURE_SCENARIO;
    const outcomes = JSON.parse(process.env.FIXTURE_OUTCOMES);
    const priorArtifactControl = scenario === "prior-attempt-artifact" && process.env.GITHUB_RUN_ATTEMPT !== "1";
    const rows = fs.readFileSync(process.env.DEPENDABOT_EVIDENCE_FIXTURE_TRACE, "utf8")
        .trim().split("\n").map(row => JSON.parse(row));
    const downloadIds = ["evidence-download", "evidence-download-wait", "evidence-download-retry"];
    const blockedDownload = ["persistent", "missing-log"].includes(scenario);
    const visibilityControl = ["transient-visibility", "persistent-visibility"].includes(scenario);
    const recoveredDownload = outcomes["evidence-download"]?.outcome === "failure";
    const downloadOutcomes = blockedDownload
        ? ["skipped", "skipped", "skipped"]
        : scenario === "persistent-visibility"
        ? ["failure", "success", "failure"]
        : scenario === "transient-visibility" || recoveredDownload
        ? ["failure", "success", "success"]
        : ["success", "skipped", "skipped"];
    for (const [index, id] of downloadIds.entries()) assert.equal(outcomes[id]?.outcome, downloadOutcomes[index], id);
    const common = {
        "updater-smoke": "success",
        "evidence-identity": "success",
        "evidence-upload": "success",
        "evidence-retry": "skipped",
        "confirmed-evidence": "success",
        ...Object.fromEntries(downloadIds.map((id, index) => [id, downloadOutcomes[index]])),
        "evidence-verify": "success",
    };
    const expected = {
        transient: { ...common, "evidence-upload": "failure", "evidence-retry": "success" },
        persistent: {
            ...common,
            "evidence-upload": "failure",
            "evidence-retry": "failure",
            "confirmed-evidence": "failure",
            "evidence-download": "skipped",
            "evidence-verify": "failure",
        },
        "missing-log": {
            ...common,
            "evidence-identity": "failure",
            "evidence-upload": "skipped",
            "confirmed-evidence": "failure",
            "evidence-download": "skipped",
            "evidence-verify": "failure",
        },
        "failed-updater": { ...common, "updater-smoke": "failure" },
        "transient-visibility": { ...common },
        "persistent-visibility": { ...common, "evidence-verify": "failure" },
        "prior-attempt-artifact": { ...common, "evidence-verify": priorArtifactControl ? "failure" : "success" },
    }[scenario];
    assert.ok(expected, `Unknown native fixture scenario ${scenario}`);
    for (const [id, outcome] of Object.entries(expected)) assert.equal(outcomes[id]?.outcome, outcome, id);
    if (scenario === "prior-attempt-artifact") {
        assert.equal(outcomes["fixture-prior-restore"]?.outcome, priorArtifactControl ? "success" : "skipped");
        assert.equal(outcomes["fixture-prior-use"]?.outcome, priorArtifactControl ? "success" : "skipped");
        if (priorArtifactControl) {
            assert.equal(outcomes["fixture-prior-restore"].outputs["cache-hit"], "true");
            assert.equal(outcomes["fixture-prior-restore"].outputs["cache-matched-key"], priorCacheKey());
        }
    }
    assert.equal(rows.filter(row => row.kind === "updater-smoke-start").length, 1, "Updater must execute exactly once");
    for (const row of rows) {
        assert.equal(row.runId, process.env.GITHUB_RUN_ID);
        assert.equal(row.runAttempt, process.env.GITHUB_RUN_ATTEMPT);
    }
    const selectedId = outcomes["confirmed-evidence"]?.outputs?.["artifact-id"];
    const uploads = rows.filter(row => row.kind === "artifact-upload-start");
    const uploadStages = scenario === "missing-log"
        ? []
        : ["transient", "persistent"].includes(scenario)
        ? ["initial", "recovery"]
        : ["initial"];
    assert.deepEqual(uploads.map(row => row.stage), uploadStages, "Official uploader invocation count");
    assert.equal(new Set(uploads.map(row => row.pid)).size, uploadStages.length);
    const downloads = rows.filter(row => row.kind === "artifact-download-start");
    const downloadStages = blockedDownload ? [] : recoveredDownload ? ["initial", "recovery"] : ["initial"];
    assert.deepEqual(downloads.map(row => row.stage), downloadStages, "Official downloader invocation count");
    assert.equal(new Set(downloads.map(row => row.pid)).size, downloadStages.length);
    for (const row of downloads) {
        assert.equal(row.selectedArtifactId, selectedId, "Same confirmed immutable artifact ID");
    }
    const hidden = rows.filter(row => row.kind === "artifact-list-selected-id-hidden");
    const hiddenStages = scenario === "transient-visibility"
        ? ["initial"]
        : scenario === "persistent-visibility"
        ? ["initial", "recovery"]
        : [];
    assert.deepEqual(hidden.map(row => row.stage), hiddenStages, "Actual selected-ID interception count");
    for (const row of hidden) {
        assert.equal(row.selectedArtifactId, selectedId);
        assert.equal(row.path, "/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts");
        assert.equal(row.statusCode, 200);
        assert.equal(row.removedCount, 1);
        assert.ok(Number.isSafeInteger(row.originalCount) && row.originalCount >= 1);
        assert.equal(row.returnedCount, row.originalCount - 1);
        assert.match(row.originalResponseSha256, /^[a-f0-9]{64}$/);
        assert.match(row.controlledResponseSha256, /^[a-f0-9]{64}$/);
        assert.notEqual(row.originalResponseSha256, row.controlledResponseSha256);
        assert.equal(row.pid, downloads.find(download => download.stage === row.stage)?.pid);
    }
    if (visibilityControl) {
        assert.equal(rows.filter(row => row.kind === "artifact-list-inconclusive").length, 0);
    }
    const receipt = directory => {
        const filename = `dependabot-smoke-evidence/${directory}/identity.json`;
        return fs.existsSync(filename) ? JSON.parse(fs.readFileSync(filename, "utf8")) : null;
    };
    const prepared = receipt("source");
    const downloaded = receipt("downloaded");
    if (scenario === "transient-visibility") {
        assert.deepEqual(downloaded, prepared);
        assert.equal(createHash("sha256").update(fs.readFileSync(
            "dependabot-smoke-evidence/downloaded/dependabot-docker-selection.log",
        )).digest("hex"), prepared.sha256);
    }
    if (scenario === "persistent-visibility") {
        assert.equal(downloaded, null, "Failed official downloads cannot supply verified evidence");
        assert.equal(fs.existsSync("dependabot-smoke-evidence/downloaded/dependabot-docker-selection.log"), false);
    }
    const preservedPriorArtifact = priorArtifactControl ? verifyPreservedPriorArtifact() : null;
    if (priorArtifactControl) {
        // Credit only restored bytes of the real, archived baseline artifact.
        assert.deepEqual(downloaded, preservedPriorArtifact.receipt);
        assert.equal(downloaded.schema, "outliner.dependabot-smoke/v1");
        assert.equal(downloaded.runId, process.env.GITHUB_RUN_ID);
        assert.equal(downloaded.runAttempt, "1");
        assert.equal(createHash("sha256").update(fs.readFileSync(
            "dependabot-smoke-evidence/downloaded/dependabot-docker-selection.log",
        )).digest("hex"), downloaded.sha256);
    }
    const failedProcesses = new Set(rows.filter(row => row.kind === "create-artifact-timeout").map(row => row.pid));
    assert.equal(failedProcesses.size, scenario === "persistent" ? 2 : scenario === "transient" ? 1 : 0);
    fs.writeFileSync("dependabot-evidence-fixture.json", `${
        JSON.stringify({
            scenario,
            phase: scenario === "prior-attempt-artifact"
                ? (priorArtifactControl ? "reject-prior-artifact" : "retain-prior-artifact-baseline")
                : "control",
            runId: process.env.GITHUB_RUN_ID,
            runAttempt: process.env.GITHUB_RUN_ATTEMPT,
            outcomes: Object.fromEntries(Object.keys(expected).map(id => [id, outcomes[id].outcome])),
            trace: rows,
            selectedArtifactId: outcomes["confirmed-evidence"]?.outputs?.["artifact-id"] ?? null,
            priorArtifactRestoreOutcome: outcomes["fixture-prior-restore"]?.outcome ?? "skipped",
            preservedPriorArtifact,
            prepared,
            downloaded,
            originalJobMustFail: !["transient", "transient-visibility"].includes(scenario)
                && !(scenario === "prior-attempt-artifact" && !priorArtifactControl),
        }, null, 2)
    }\n`);
    console.log(`Confirmed native ${scenario} outcomes; updater executed once and skipped steps were not credited.`);
} else {
    throw new Error(`Unknown native fixture operation ${mode}`);
}
