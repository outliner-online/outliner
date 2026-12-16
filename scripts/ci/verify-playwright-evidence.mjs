import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const [project, browser, nativeProject, shard = "all"] = process.argv.slice(2);
const { PW_EVIDENCE_DIR: dir, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: commit } = process.env;
assert(/^[1-9]\d*$/.test(run) && /^[1-9]\d*$/.test(attempt) && /^[a-f0-9]{40}$/.test(commit), "Invalid CI scope");
const scope = { invocation: path.basename(dir), execution: `${run}-${attempt}`, commit, project, browser, shard };
const named = value => typeof value === "string" && value.trim().length > 0;
const label = test => JSON.stringify([test.project, test.file, test.line, ...test.titles]);
const safe = value => value.replaceAll("##[", "\\u0023#[");
let valid = true;

function inventory(phase) {
    const file = path.join(dir, phase + ".json");
    if (phase === "execution" && !fs.existsSync(file)) {
        console.error("Missing execution report");
        return new Map();
    }
    const report = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(report.scope, scope, "Wrong Playwright evidence scope");
    assert.equal(report.phase, phase);
    if (report.status !== "passed" || report.invalid !== false) valid = false;
    assert(Array.isArray(report.cases), "Malformed Playwright inventory");
    if (phase === "collection") assert(report.cases.length, "Empty Playwright inventory");
    const byId = new Map();
    const labels = new Set();
    for (const test of report.cases) {
        assert(named(test.id) && named(test.file) && Number.isSafeInteger(test.line) && test.line > 0);
        assert(Array.isArray(test.titles) && test.titles.length && test.titles.every(named), "Missing title");
        assert(test.project === nativeProject && test.browser === browser, "Wrong project or browser");
        assert(!byId.has(test.id) && !labels.has(label(test)), "Duplicate Playwright case");
        assert(Array.isArray(test.attempts) && (phase === "execution" || !test.attempts.length));
        labels.add(label(test));
        byId.set(test.id, test);
    }
    return byId;
}

const expected = inventory("collection");
const actual = inventory("execution");
console.log(`Playwright ${project} ${scope.execution} ${commit} expected=${expected.size}`);
for (const [id, test] of expected) {
    const result = actual.get(id);
    const attempts = result?.attempts ?? [];
    if (result && label(test) !== label(result)) {
        console.error(`  MISMATCH ${safe(label(test))} vs ${safe(label(result))}`);
        valid = false;
    }
    actual.delete(id);
    const outcomes = attempts.map(({ retry, status, expected }, index) => {
        assert(retry === index, "Invalid retry sequence");
        if (status === "passed" && expected === "passed") return "PASS";
        if (status === "skipped" && expected === "skipped") return "SKIP";
        if (status === "skipped") return "ABSENT";
        assert(["failed", "timedOut", "interrupted"].includes(status), "Invalid native result");
        return `FAIL(${status})`;
    });
    console.log(`  ${outcomes.join(" → RETRY ") || "ABSENT"} ${safe(label(test))}`);
    if (!["PASS", "SKIP"].includes(outcomes.at(-1)) || outcomes.includes("ABSENT")) valid = false;
}
for (const test of actual.values()) console.error(`  EXTRA ${safe(label(test))}`);
assert(valid && !actual.size, "Playwright execution failed or did not match collection");
console.log("Verified exact Playwright selection and named outcomes");
