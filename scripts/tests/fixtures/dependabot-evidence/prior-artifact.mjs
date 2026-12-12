import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const retained = "dependabot-prior-evidence";
const downloaded = "dependabot-smoke-evidence/downloaded";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export function priorCacheKey() {
    assert.match(process.env.GITHUB_RUN_ID ?? "", /^[1-9]\d*$/);
    assert.match(process.env.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/);
    return `dependabot-prior-evidence-${process.env.GITHUB_RUN_ID}-attempt-1-${process.env.GITHUB_SHA}`;
}
export function verifyPreservedPriorArtifact() {
    const baselineBytes = fs.readFileSync(`${retained}/baseline.json`);
    const baseline = JSON.parse(baselineBytes);
    assert.equal(baseline.scenario, "prior-attempt-artifact");
    assert.equal(baseline.phase, "retain-prior-artifact-baseline");
    assert.equal(baseline.runId, process.env.GITHUB_RUN_ID);
    assert.equal(baseline.runAttempt, "1");
    assert.equal(baseline.originalJobMustFail, false);
    assert.match(baseline.selectedArtifactId ?? "", /^[1-9]\d*$/);
    for (
        const id of ["updater-smoke", "evidence-identity", "evidence-upload", "confirmed-evidence", "evidence-verify"]
    ) {
        assert.equal(baseline.outcomes[id], "success", `Incomplete baseline ${id}`);
    }
    const downloadIds = ["evidence-download", "evidence-download-wait", "evidence-download-retry"];
    const expectedDownload = baseline.outcomes["evidence-download"] === "success"
        ? ["success", "skipped", "skipped"]
        : ["failure", "success", "success"];
    assert.deepEqual(downloadIds.map(id => baseline.outcomes[id]), expectedDownload,
        "The baseline must have one successful official download path");
    assert.equal(baseline.outcomes["evidence-retry"], "skipped");
    assert.equal(baseline.trace.filter(row => row.kind === "updater-smoke-start").length, 1);
    for (const row of baseline.trace) {
        assert.equal(row.runId, process.env.GITHUB_RUN_ID);
        assert.equal(row.runAttempt, "1");
    }
    assert.deepEqual(fs.readdirSync(`${retained}/artifact`).sort(), ["dependabot-docker-selection.log",
        "identity.json"]);
    const receiptBytes = fs.readFileSync(`${retained}/artifact/identity.json`);
    const receipt = JSON.parse(receiptBytes);
    assert.deepEqual(receipt, baseline.prepared);
    assert.deepEqual(receipt, baseline.downloaded);
    assert.equal(receipt.schema, "outliner.dependabot-smoke/v1");
    assert.equal(receipt.runId, process.env.GITHUB_RUN_ID);
    assert.equal(receipt.runAttempt, "1");
    assert.match(receipt.sha256, /^[a-f0-9]{64}$/);
    assert.equal(digest(fs.readFileSync(`${retained}/artifact/dependabot-docker-selection.log`)), receipt.sha256);
    return {
        artifactId: baseline.selectedArtifactId,
        receipt,
        baselineProofSha256: digest(baselineBytes),
        receiptSha256: digest(receiptBytes),
        logSha256: receipt.sha256,
        cacheKey: priorCacheKey(),
    };
}
function main(mode) {
    if (mode === "preserve") {
        assert.equal(process.env.GITHUB_RUN_ATTEMPT, "1");
        fs.rmSync(retained, { recursive: true, force: true });
        fs.mkdirSync(retained);
        // Preserve the actual verified download and its native observation file.
        // Neither receipt, log, artifact ID nor proof bytes are rewritten.
        fs.cpSync(downloaded, `${retained}/artifact`, { recursive: true });
        fs.copyFileSync("dependabot-evidence-fixture.json", `${retained}/baseline.json`);
    } else if (mode === "restore") {
        assert.notEqual(process.env.GITHUB_RUN_ATTEMPT, "1");
        assert.equal(process.env.PRIOR_CACHE_HIT, "true", "An exact preserved baseline cache hit is required");
        assert.equal(process.env.PRIOR_CACHE_MATCHED_KEY, priorCacheKey());
        assert.equal(fs.existsSync(downloaded), false, "Clear the current download before restoring prior bytes");
    } else throw new Error("Usage: prior-artifact.mjs preserve|restore");
    const evidence = verifyPreservedPriorArtifact();
    if (mode === "restore") fs.cpSync(`${retained}/artifact`, downloaded, { recursive: true });
    console.log(
        `${mode}: preserved artifact ${evidence.artifactId} from this run's first attempt; original bytes unchanged.`,
    );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        main(process.argv[2]);
    } catch (error) {
        console.error(`Fixture prior-artifact provenance is inconclusive: ${error.message}`);
        process.exitCode = 1;
    }
}
