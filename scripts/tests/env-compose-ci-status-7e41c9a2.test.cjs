const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { phases } = require("../ci/compose-progress.cjs");
const root = path.resolve(__dirname, "../..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/ci-onprem.yml"), "utf8");
// Execute the actual inline production publisher, including its artifact path binding.
const entry = workflow.split("        run: |\n").find(part => part.startsWith("          python3 - <<'PY_STATUS'\n"))
    .split("          PY_STATUS")[0].split("\n").slice(1).map(line => line.slice(10)).join("\n");
const order = ["diagnostics", "checkout", "toolchain", "diagnostic_tests", "root_npm", "client_npm",
    "browser_dependencies", "suite"];

function classify(t, failed, events, extra = {}, reporterResult) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "compose-ci-contract-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const dir = path.join(temp, "onprem-compose-status");
    fs.mkdirSync(dir);
    if (events !== undefined) fs.writeFileSync(path.join(dir, "progress.json"), JSON.stringify(events));
    if (reporterResult !== undefined) {
        fs.writeFileSync(path.join(dir, "progress.json.result"), JSON.stringify({ status: reporterResult }));
    }
    const steps = Object.fromEntries(order.map((key, index) => [key, {
        outcome: failed === undefined
            ? "success"
            : index < order.indexOf(failed)
            ? "success"
            : key === failed
            ? "failure"
            : "skipped",
    }]));
    const result = spawnSync("python3", ["-c", entry], {
        env: {
            ...process.env,
            RUNNER_TEMP: temp,
            STEP_OUTCOMES: JSON.stringify(steps),
            TRACE_RUN_ID: "48918899043",
            ...extra,
        },
        encoding: "utf8",
    });
    assert.equal(result.stderr, "");
    const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
    assert.equal(report.schema, "outliner.compose-ci/v1");
    assert.equal(report.trace.run_id, "48918899043");
    assert.equal(report.retry.eligible, false);
    assert.ok(fs.statSync(path.join(dir, "report.json")).size < 8192);
    return { report, code: result.status };
}

test("every required setup failure remains failed and tests did not start", t => {
    for (const stage of order.slice(0, -1)) {
        const { report, code } = classify(t, stage);
        assert.equal(code, 0); // Reporting does not overwrite the authentic failed step.
        assert.equal(report.stage, stage);
        assert.equal(report.outcome, "failure");
        assert.equal(report.test_execution, "not-started");
    }
});

test("external package refusal text cannot grant retry or imply an assertion failure", t => {
    const { report } = classify(t, "browser_dependencies", undefined, {
        UNTRUSTED_STDOUT: "E: https://packages.microsoft.com/ubuntu/24.04/prod noble InRelease 403 Forbidden; exit 100",
    });
    assert.equal(report.reason, "browser-dependency-command-failed-cause-unverified");
    assert.equal(report.suite_reached, "not-started");
});

test("intentional fixtures and runtime checks are suite failures, never setup retries", t => {
    for (const index of [1, 4, 6, 7]) {
        const { report } = classify(t, "suite", phases.slice(0, index + 1), { UNTRUSTED_STDOUT: "403 Forbidden" });
        assert.equal(report.stage, phases[index]);
        assert.equal(report.reason, "suite-command-failed-cause-unverified");
        assert.equal(report.test_execution, index >= 6 ? "started" : "not-started");
        assert.equal(report.outcome, "failure");
    }
});

test("missing, shifted, oversized or canned progress cannot report success", t => {
    for (const events of [undefined, [], ["complete"], phases.slice(1), phases.slice(0, -1), ["x".repeat(2048)]]) {
        const { report, code } = classify(t, undefined, events);
        assert.equal(code, 1);
        assert.equal(report.outcome, "unknown");
    }
    assert.equal(classify(t, undefined, phases, {}, "passed").report.outcome, "success");
    const steps = Object.fromEntries(order.map(key => [key, { outcome: key === "suite" ? "skipped" : "success" }]));
    assert.equal(classify(t, undefined, undefined, { STEP_OUTCOMES: JSON.stringify(steps) }).code, 1);
});

test("Playwright semantic failure and timeout have fixed results, never retry eligibility", t => {
    for (const result of ["failed", "timedout", "interrupted"]) {
        const { report } = classify(t, "suite", phases.slice(0, 7), {}, result);
        assert.equal(report.reason, "playwright-reported-" + result);
        assert.equal(report.playwright_result, result);
        assert.equal(report.test_execution, "started");
    }
    assert.equal(classify(t, undefined, phases).code, 1);
    assert.equal(classify(t, "suite", phases.slice(0, 6)).report.test_execution, "unknown");
    assert.equal(classify(t, "browser_dependencies", undefined, {}, "passed").report.playwright_result, "unknown");
});

test("cancellation and missing native result stay cancellation or unknown", t => {
    for (const outcome of ["cancelled", "unknown"]) {
        const steps = Object.fromEntries(order.map(key => [key, { outcome: key === "suite" ? outcome : "success" }]));
        const { report } = classify(t, undefined, undefined, { STEP_OUTCOMES: JSON.stringify(steps) });
        assert.equal(report.outcome, outcome);
        assert.equal(report.test_execution, "unknown");
    }
    assert.equal(classify(t, "checkout", phases).report.test_execution, "not-started");
});

test("production marker and reporter enforce ordered entry and actual test begin", t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "compose-ci-marker-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const progress = path.join(temp, "progress.json");
    const marker = path.join(root, "scripts/ci/compose-progress.cjs");
    const run = phase => spawnSync(process.execPath, [marker, phase], {
        env: { ...process.env, COMPOSE_CI_PROGRESS: progress },
    });
    assert.notEqual(run("complete").status, 0);
    for (const phase of phases.slice(0, 6)) assert.equal(run(phase).status, 0);
    const previous = process.env.COMPOSE_CI_PROGRESS;
    process.env.COMPOSE_CI_PROGRESS = progress;
    t.after(() => {
        if (previous === undefined) delete process.env.COMPOSE_CI_PROGRESS;
        else process.env.COMPOSE_CI_PROGRESS = previous;
    });
    const Reporter = require("../ci/compose-reporter.cjs");
    const reporter = new Reporter();
    reporter.onTestBegin();
    reporter.onTestBegin();
    assert.deepEqual(JSON.parse(fs.readFileSync(progress)), phases.slice(0, 7));
    const recovery = { location: { file: "/compose-onprem/onp-compose-recovery-d0c5e558.spec.ts" } };
    reporter.onTestEnd(recovery, { status: "skipped" });
    assert.deepEqual(reporter.onEnd({ status: "passed" }), { status: "failed" });
    assert.equal(fs.existsSync(`${progress}.result`), false);
    reporter.onTestEnd(recovery, { status: "passed" });
    reporter.onEnd({ status: "passed" });
    assert.deepEqual(JSON.parse(fs.readFileSync(`${progress}.result`)), { status: "passed" });
    reporter.onEnd({ status: "failed" });
    assert.deepEqual(JSON.parse(fs.readFileSync(`${progress}.result`)), { status: "failed" });
});

test("workflow owns the offline tests, finalizer and exact artifact, without failure masking", () => {
    assert.match(workflow, /run: node --test scripts\/tests\/env-compose-ci-status-7e41c9a2.test.cjs/);
    assert.match(workflow, /scripts\/ci\/compose-\*/);
    assert.match(workflow, /scripts\/tests\/env-compose-ci-\*/);
    assert.match(workflow, /id: status\n        if: always\(\)/);
    assert.match(workflow, /id: publish_status\n        if: always\(\)/);
    assert.match(workflow,
        /path: \$\{\{ runner.temp \}\}\/onprem-compose-status\/report.json\n          if-no-files-found: error/);
    assert.doesNotMatch(workflow, /continue-on-error/);
    const setup = workflow.split("id: browser_dependencies\n")[1].split("id: status\n")[0];
    assert.doesNotMatch(setup, /--with-deps|install-deps|\bif:|\|\||always\(\)/);
    assert.match(setup, /PLAYWRIGHT_BROWSERS_PATH: \$\{\{ runner.temp \}\}\/onprem-compose-chromium/);
    assert.match(setup,
        /set -euo pipefail\s+node scripts\/ci\/compose-browser.cjs\s+node --test scripts\/tests\/env-compose-ci-browser-e192bb04.test.cjs/);
    assert.match(setup,
        /id: suite\s+env:[\s\S]+COMPOSE_CHROMIUM_EXECUTABLE: \$\{\{ steps.browser_dependencies.outputs.chromium \}\}/);
    assert.match(setup, /! -x "\$COMPOSE_CHROMIUM_EXECUTABLE"[\s\S]+exit 1\s+fi\s+scripts\/test-onprem-compose.sh/);
    assert.match(fs.readFileSync(path.join(root, "client/playwright.compose-onprem.config.ts"), "utf8"),
        /executablePath: process.env.COMPOSE_CHROMIUM_EXECUTABLE/);
    const shell = fs.readFileSync(path.join(root, "scripts/test-onprem-compose.sh"), "utf8");
    const markers = [...shell.matchAll(/^mark ([a-z-]+)$/gm)].map(match => match[1]);
    assert.deepEqual(markers, phases.filter(phase => phase !== "test-begin"));
    assert.ok(shell.includes("mark intentional-config-fixtures\nif env -u OUTLINER_LOCAL_PASSWORD"));
    assert.ok(
        shell.includes(
            'mark compose-build\n"${COMPOSE[@]}" build\nmark compose-startup\n"${COMPOSE[@]}" up -d --wait\nmark runtime-checks',
        ),
    );
    assert.match(shell,
        /mark browser-runner\nnpx playwright test --config playwright.compose-onprem.config.ts\nmark post-browser-audit/);
    assert.match(fs.readFileSync(path.join(root, "client/playwright.compose-onprem.config.ts"), "utf8"),
        /\.\.\/scripts\/ci\/compose-reporter.cjs/);
});
