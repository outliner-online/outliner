// Test-only boundary injection. Production workflows never load this module.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

const trace = process.env.DEPENDABOT_EVIDENCE_FIXTURE_TRACE;
assert.ok(trace, "Native evidence fixture requires a trace path");
const identity = {
    runId: process.env.GITHUB_RUN_ID,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT,
};
const record = (row) => fs.appendFileSync(trace, `${JSON.stringify({ ...identity, ...row })}\n`);
const entry = path.resolve(process.argv[1]);

if (entry === path.resolve("scripts/tests/dependabot-docker-selection-smoke.mjs")) {
    record({ kind: "updater-smoke-start", pid: process.pid });
}

if (/\/_actions\/actions\/upload-artifact\/[^/]+\/dist\/upload\/index\.js$/.test(entry)) {
    assert.equal(process.env.INPUT_NAME, `dependabot-docker-selection-${identity.runAttempt}`);
    record({
        kind: "artifact-upload-start",
        stage: process.env.INPUT_OVERWRITE === "true" ? "recovery" : "initial",
        pid: process.pid,
    });
}

if (process.env.DEPENDABOT_FIXTURE_DOWNLOAD_STAGE) {
    assert.match(entry, /\/_actions\/actions\/download-artifact\/[^/]+\/dist\/index\.js$/);
    const stage = process.env.DEPENDABOT_FIXTURE_DOWNLOAD_STAGE;
    assert.ok(stage === "initial" || stage === "recovery");
    const selectedArtifactId = process.env.DEPENDABOT_FIXTURE_SELECTED_ARTIFACT_ID;
    assert.match(selectedArtifactId ?? "", /^[1-9]\d*$/);
    assert.equal(process.env["INPUT_ARTIFACT-IDS"]?.trim(), selectedArtifactId);
    assert.equal(process.env.INPUT_NAME ?? "", "");
    record({ kind: "artifact-download-start", stage, selectedArtifactId, pid: process.pid });
    if (process.env.DEPENDABOT_FIXTURE_HIDE_ARTIFACT === "true") {
        const { installVisibilityControl } = require("./visibility.cjs");
        const expected = new URL(process.env.ACTIONS_RESULTS_URL);
        assert.equal(expected.protocol, "https:");
        installVisibilityControl(https, expected.origin, selectedArtifactId,
            row => record({ ...row, stage, pid: process.pid }));
        syncBuiltinESMExports();
    }
}

if (process.env.DEPENDABOT_FIXTURE_CREATE_TIMEOUT === "true") {
    assert.match(entry, /\/_actions\/actions\/upload-artifact\/[^/]+\/dist\/upload\/index\.js$/);
    const expected = new URL(process.env.ACTIONS_RESULTS_URL);
    const createPath = "/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact";
    const request = https.request;
    https.request = function(...args) {
        // The official Actions HTTP client uses RequestOptions. Also handle the
        // standard URL overload without widening the intercepted service route.
        const first = args[0];
        const url = first instanceof URL || typeof first === "string" ? new URL(first) : null;
        const options = url ? (typeof args[1] === "object" ? args[1] : {}) : first;
        const origin = url?.origin
            ?? `https://${options.hostname ?? options.host}${
                options.port && String(options.port) !== "443" ? `:${options.port}` : ""
            }`;
        const pathname = url?.pathname ?? options.path;
        const result = request.apply(this, args);
        if (origin === expected.origin && pathname === createPath && options.method === "POST") {
            record({ kind: "create-artifact-timeout", path: createPath, code: "ETIMEDOUT", pid: process.pid });
            // Destroy the real ClientRequest only after the official caller has
            // attached its error listener. The uploader owns failure reporting.
            process.nextTick(() => result.destroy(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" })));
        }
        return result;
    };
    syncBuiltinESMExports();
}
