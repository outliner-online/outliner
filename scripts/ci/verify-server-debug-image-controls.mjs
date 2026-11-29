import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const evidenceDirectory = process.argv[2];
if (!evidenceDirectory) throw new Error("Usage: verify-server-debug-image-controls.mjs <evidence-directory>");
if (process.env.MATRIX_RESULT !== "success") {
    throw new Error(`Server debug-image matrix did not succeed: ${process.env.MATRIX_RESULT || "missing"}`);
}

const expected = new Set([
    "normal",
    "cache-error",
    "cache-timeout",
    "build-failure",
    "native-smoke-failure",
    "offline-smoke-failure",
]);
const evidence = new Map();
for (const file of readdirSync(evidenceDirectory).filter((candidate) => candidate.endsWith(".json"))) {
    const value = JSON.parse(readFileSync(path.join(evidenceDirectory, file), "utf8"));
    if (!expected.has(value.scenario)) throw new Error(`Unexpected scenario evidence: ${value.scenario}`);
    if (evidence.has(value.scenario)) throw new Error(`Duplicate scenario evidence: ${value.scenario}`);
    if (value.jobtimeoutminutes !== 30) throw new Error(`${value.scenario}: job timeout changed`);
    evidence.set(value.scenario, value);
}
if (evidence.size !== expected.size) {
    const missing = [...expected].filter((scenario) => !evidence.has(scenario));
    throw new Error(`Missing scenario evidence: ${missing.join(", ")}`);
}

assertOutcomes("normal", { build_outcome: "success", native_outcome: "success", offline_outcome: "success" });
const normal = evidence.get("normal");
const normalCacheOutcomeIsValid = (normal.cache_outcome === "success" && normal.diagnostic_outcome === "skipped")
    || (normal.cache_outcome === "failure" && normal.diagnostic_outcome === "success");
if (!normalCacheOutcomeIsValid) {
    throw new Error(
        `normal: cache outcome ${normal.cache_outcome} and diagnostic outcome ${normal.diagnostic_outcome} are inconsistent`,
    );
}
for (const scenario of ["cache-error", "cache-timeout"]) {
    assertOutcomes(scenario, { cache_outcome: "failure", diagnostic_outcome: "success" });
}
assertOutcomes("build-failure", {
    build_outcome: "failure",
    native_outcome: "skipped",
    offline_outcome: "skipped",
});
assertOutcomes("native-smoke-failure", { native_outcome: "failure", offline_outcome: "success" });
assertOutcomes("offline-smoke-failure", { native_outcome: "success", offline_outcome: "failure" });

for (const scenario of ["normal", "cache-error", "cache-timeout", "native-smoke-failure", "offline-smoke-failure"]) {
    const value = evidence.get(scenario);
    if (!value.native_image_id || value.native_image_id !== value.offline_image_id) {
        throw new Error(`${scenario}: smoke steps did not report the same non-empty image identity`);
    }
}

function assertOutcomes(scenario, outcomes) {
    const value = evidence.get(scenario);
    for (const [key, expectedValue] of Object.entries(outcomes)) {
        if (value[key] !== expectedValue) {
            throw new Error(`${scenario}: expected ${key}=${expectedValue}, got ${value[key]}`);
        }
    }
}
