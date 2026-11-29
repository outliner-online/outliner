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
    const common = { jobtimeoutminutes: 30, native_image_id: "sha256:new", offline_image_id: "sha256:new" };
    const scenarios = {
        normal: {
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
        },
        "cache-timeout": {
            cache_outcome: "failure",
            diagnostic_outcome: "success",
            native_outcome: "success",
            offline_outcome: "success",
        },
        "build-failure": {
            build_outcome: "failure",
            native_outcome: "skipped",
            offline_outcome: "skipped",
            native_image_id: "",
            offline_image_id: "",
        },
        "native-smoke-failure": { native_outcome: "failure", offline_outcome: "success" },
        "offline-smoke-failure": { native_outcome: "success", offline_outcome: "failure" },
    };
    for (const [scenario, value] of Object.entries(scenarios)) {
        fs.writeFileSync(path.join(directory, `${scenario}.json`), JSON.stringify({ ...common, scenario, ...value }));
    }

    expect(() => runVerifier(directory)).not.toThrow();

    fs.writeFileSync(
        path.join(directory, "normal.json"),
        JSON.stringify({
            ...common,
            scenario: "normal",
            build_outcome: "success",
            cache_outcome: "failure",
            diagnostic_outcome: "success",
            native_outcome: "success",
            offline_outcome: "success",
        }),
    );
    expect(() => runVerifier(directory)).not.toThrow();

    const inconsistentNormal = JSON.parse(fs.readFileSync(path.join(directory, "normal.json"), "utf8"));
    inconsistentNormal.diagnostic_outcome = "skipped";
    fs.writeFileSync(path.join(directory, "normal.json"), JSON.stringify(inconsistentNormal));
    expect(() => runVerifier(directory)).toThrow(
        /cache outcome failure and diagnostic outcome skipped are inconsistent/,
    );

    inconsistentNormal.diagnostic_outcome = "success";
    fs.writeFileSync(path.join(directory, "normal.json"), JSON.stringify(inconsistentNormal));

    fs.rmSync(path.join(directory, "cache-timeout.json"));
    expect(() => runVerifier(directory)).toThrow(/Missing scenario evidence: cache-timeout/);
});

function runVerifier(directory: string): void {
    execFileSync(process.execPath, [verifier, directory], {
        env: { ...process.env, MATRIX_RESULT: "success" },
        stdio: "pipe",
    });
}
