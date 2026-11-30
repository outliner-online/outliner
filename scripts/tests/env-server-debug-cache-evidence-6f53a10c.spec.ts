import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const verifier = path.join(root, "scripts/ci/verify-server-debug-image-controls.mjs");

test("aggregates executed debug-image scenario outcomes and rejects missing production evidence", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "debug-image-controls-"));
    const common = {
        jobtimeoutminutes: 30,
        native_image_id: "sha256:new",
        offline_image_id: "sha256:new",
        cache_bound_seconds: "300",
    };
    const scenarios = {
        normal: {
            build_outcome: "success",
            cache_outcome: "success",
            diagnostic_outcome: "skipped",
            native_outcome: "success",
            offline_outcome: "success",
        },
        "cache-healthy": {
            build_outcome: "success",
            cache_outcome: "success",
            diagnostic_outcome: "skipped",
            native_outcome: "success",
            offline_outcome: "success",
        },
        "cache-error": {
            cache_outcome: "failure",
            diagnostic_outcome: "success",
            native_outcome: "success",
            offline_outcome: "success",
            cache_duration_seconds: "2",
        },
        "cache-timeout": {
            cache_outcome: "failure",
            diagnostic_outcome: "success",
            native_outcome: "success",
            offline_outcome: "success",
            cache_duration_seconds: "300",
        },
    };
    for (const [scenario, value] of Object.entries(scenarios)) {
        fs.writeFileSync(path.join(directory, `${scenario}.json`), JSON.stringify({ ...common, scenario, ...value }));
    }

    expect(() => runVerifier(directory)).not.toThrow();

    const normal = JSON.parse(fs.readFileSync(path.join(directory, "normal.json"), "utf8"));
    normal.cache_outcome = "failure";
    normal.diagnostic_outcome = "success";
    fs.writeFileSync(path.join(directory, "normal.json"), JSON.stringify(normal));
    expect(() => runVerifier(directory)).not.toThrow();

    normal.diagnostic_outcome = "skipped";
    fs.writeFileSync(path.join(directory, "normal.json"), JSON.stringify(normal));
    expect(() => runVerifier(directory)).toThrow(/optional cache outcome was not healthy or visibly diagnosed/);

    normal.cache_outcome = "success";
    normal.diagnostic_outcome = "skipped";
    fs.writeFileSync(path.join(directory, "normal.json"), JSON.stringify(normal));

    const healthy = JSON.parse(fs.readFileSync(path.join(directory, "cache-healthy.json"), "utf8"));
    healthy.cache_outcome = "failure";
    healthy.diagnostic_outcome = "success";
    fs.writeFileSync(path.join(directory, "cache-healthy.json"), JSON.stringify(healthy));
    expect(() => runVerifier(directory)).toThrow(/cache-healthy: expected cache_outcome=success, got failure/);
    healthy.cache_outcome = "success";
    healthy.diagnostic_outcome = "skipped";
    healthy.offline_image_id = "sha256:stale";
    fs.writeFileSync(path.join(directory, "cache-healthy.json"), JSON.stringify(healthy));
    expect(() => runVerifier(directory)).toThrow(
        /cache-healthy: smoke steps did not report the same non-empty image identity/,
    );
    healthy.offline_image_id = healthy.native_image_id;
    fs.writeFileSync(path.join(directory, "cache-healthy.json"), JSON.stringify(healthy));

    const timeout = JSON.parse(fs.readFileSync(path.join(directory, "cache-timeout.json"), "utf8"));
    timeout.cache_duration_seconds = "2";
    fs.writeFileSync(path.join(directory, "cache-timeout.json"), JSON.stringify(timeout));
    expect(() => runVerifier(directory)).toThrow(/delayed cache export did not reach bound/);
    timeout.cache_duration_seconds = "300";
    fs.writeFileSync(path.join(directory, "cache-timeout.json"), JSON.stringify(timeout));

    const promptError = JSON.parse(fs.readFileSync(path.join(directory, "cache-error.json"), "utf8"));
    promptError.cache_duration_seconds = "300";
    fs.writeFileSync(path.join(directory, "cache-error.json"), JSON.stringify(promptError));
    expect(() => runVerifier(directory)).toThrow(/prompt cache error did not finish before bound/);
    promptError.cache_duration_seconds = "2";
    fs.writeFileSync(path.join(directory, "cache-error.json"), JSON.stringify(promptError));

    delete promptError.cache_duration_seconds;
    fs.writeFileSync(path.join(directory, "cache-error.json"), JSON.stringify(promptError));
    expect(() => runVerifier(directory)).toThrow(/missing numeric cache timing evidence/);
    promptError.cache_duration_seconds = "2";
    fs.writeFileSync(path.join(directory, "cache-error.json"), JSON.stringify(promptError));

    fs.rmSync(path.join(directory, "cache-timeout.json"));
    expect(() => runVerifier(directory)).toThrow(/Missing scenario evidence: cache-timeout/);
});

function runVerifier(directory: string): void {
    execFileSync(process.execPath, [verifier, directory], {
        env: { ...process.env, MATRIX_RESULT: "success" },
        stdio: "pipe",
    });
}
