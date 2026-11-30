import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const evidenceDirectory = process.argv[2];
if (!evidenceDirectory) throw new Error("Usage: verify-server-debug-image-controls.mjs <evidence-directory>");
if (process.env.MATRIX_RESULT !== "success") {
    throw new Error(`Server debug-image matrix did not succeed: ${process.env.MATRIX_RESULT || "missing"}`);
}

const expected = new Set([
    "normal",
    "cache-healthy",
    "cache-error",
    "cache-timeout",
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

assertOutcomes("normal", {
    build_outcome: "success",
    native_outcome: "success",
    offline_outcome: "success",
});
assertOptionalCacheOutcome("normal");
assertOutcomes("cache-healthy", {
    build_outcome: "success",
    cache_outcome: "success",
    diagnostic_outcome: "skipped",
    native_outcome: "success",
    offline_outcome: "success",
});
assertOptionalCacheOutcome("cache-error");
assertOutcomes("cache-error", { cache_outcome: "failure", diagnostic_outcome: "success" });
assertOutcomes("cache-timeout", { cache_outcome: "failure", diagnostic_outcome: "success" });
assertTiming("cache-error", (duration, bound) => duration < bound, "prompt cache error did not finish before bound");
assertTiming("cache-timeout", (duration, bound) => duration >= bound, "delayed cache export did not reach bound");
for (const scenario of ["normal", "cache-healthy", "cache-error", "cache-timeout"]) {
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

function assertOptionalCacheOutcome(scenario) {
    const value = evidence.get(scenario);
    const healthy = value.cache_outcome === "success" && value.diagnostic_outcome === "skipped";
    const diagnosedFailure = value.cache_outcome === "failure" && value.diagnostic_outcome === "success";
    if (!healthy && !diagnosedFailure) {
        throw new Error(
            `${scenario}: optional cache outcome was not healthy or visibly diagnosed `
                + `(cache=${value.cache_outcome}, diagnostic=${value.diagnostic_outcome})`,
        );
    }
}

function assertTiming(scenario, predicate, message) {
    const value = evidence.get(scenario);
    if (!/^\d+$/.test(value.cache_duration_seconds) || !/^\d+$/.test(value.cache_bound_seconds)) {
        throw new Error(
            `${scenario}: missing numeric cache timing evidence (duration=${value.cache_duration_seconds}, bound=${value.cache_bound_seconds})`,
        );
    }
    const duration = Number(value.cache_duration_seconds);
    const bound = Number(value.cache_bound_seconds);
    if (!Number.isFinite(duration) || !Number.isFinite(bound) || bound !== 300 || !predicate(duration, bound)) {
        throw new Error(
            `${scenario}: ${message} (duration=${value.cache_duration_seconds}, bound=${value.cache_bound_seconds})`,
        );
    }
}
