/** @feature ENV-55bfc2a1 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-evidence-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const sha = "a".repeat(40);
const env = {
    ...process.env,
    GITHUB_RUN_ID: "45",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_SHA: sha,
    E2E_EXECUTION_ID: "45-2",
    E2E_PROJECT: "onprem",
    E2E_BROWSER: "chromium",
    PW_EVIDENCE_CHECKOUT: sha,
    PW_EVIDENCE_DIR: dir,
};
const script = (name: string) => path.join(root, "scripts/ci", name + ".mjs");
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name + ".json"), "utf8"));
function run(args: string[], environment: NodeJS.ProcessEnv = env) {
    const log = path.join(dir, "output.log");
    const fd = fs.openSync(log, "w");
    try {
        const result = spawnSync(process.execPath, args, { cwd: dir, env: environment, stdio: ["ignore", fd, fd] });
        if (result.error) throw result.error;
        return { status: result.status, stdout: fs.readFileSync(log, "utf8") };
    } finally {
        fs.closeSync(fd);
    }
}
const verify = () => run([script("verify-playwright-evidence"), "onprem", "chromium", ""]);

beforeAll(() => {
    fs.symlinkSync(path.join(root, "client/node_modules"), path.join(dir, "node_modules"), "dir");
    const config = "playwright.onprem.config.ts";
    fs.copyFileSync(path.join(root, "client", config), path.join(dir, config));
    fs.mkdirSync(path.join(dir, "e2e/onprem"), { recursive: true });
    fs.writeFileSync(path.join(dir, "e2e/onprem/native.spec.ts"), `
        import { test } from "@playwright/test";
        import { appendFileSync } from "node:fs";
        test("selected \\n::warning:: ##[error]", () => appendFileSync("runs", "x"));
        test.skip("selected skip", () => {});
        test("excluded", () => { throw Error("filter lost"); });
    `);
    const selection = ["node_modules/playwright/cli.js", "test", "--config", config, "--grep", "selected"];
    const reporter = script("playwright-evidence-reporter");
    for (
        const [phase, args] of [
            ["baseline", ["--list", "--reporter=" + script("playwright-collection-reporter")]],
            ["collection", ["--list", "--reporter=" + reporter]],
            ["execution", ["--reporter=list," + reporter]],
        ] as const
    ) {
        const result = run([...selection, ...args], {
            ...env,
            PW_EVIDENCE_PHASE: phase,
            PLAYWRIGHT_COLLECTION_OUTPUT: path.join(dir, "baseline.json"),
        });
        expect(result.status, result.stdout).toBe(0);
    }
});

it("matches the original filtered collection, runs once and separates explicit skips", () => {
    expect(read("collection").cases.map(({ id, attempts, ...identity }: Record<string, unknown>) => identity))
        .toEqual(read("baseline").cases);
    expect(fs.readFileSync(path.join(dir, "runs"), "utf8")).toBe("x");
    const result = verify();
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain('PASS ["","native.spec.ts",4,"selected');
    expect(result.stdout).toContain('SKIP ["","native.spec.ts",5,"selected skip"]');
    expect(result.stdout).not.toMatch(/\n::|##\[/);
});

it("rejects stale scopes, duplicates, missing and substituted cases and invalid attempts", () => {
    for (const phase of ["collection", "execution"]) {
        const original = read(phase);
        const file = path.join(dir, phase + ".json");
        const first = original.cases[0];
        const cases = (change: object) => ({ cases: [{ ...first, ...change }, original.cases[1]] });
        const changes = [
            { status: "failed" },
            { invalid: true },
            { cases: [] },
            { cases: [first] },
            { cases: [first, first] },
            cases({ titles: [] }),
            cases({ id: "replacement" }),
            cases({ line: 99 }),
            cases({ project: "other" }),
            ...[{ execution: "45-1" }, { execution: "44-2" }, { commit: "b".repeat(40) }, { shard: "1/2" }, {
                invocation: "old",
            }, { project: "new-4" }].map(change => ({ scope: { ...original.scope, ...change } })),
        ];
        if (phase === "execution") {
            const pass = first.attempts[0];
            const fail = { ...pass, status: "failed" };
            fs.writeFileSync(file,
                JSON.stringify({ ...original, ...cases({ attempts: [fail, { ...pass, retry: 1 }] }) }));
            const retry = verify();
            expect(retry.status).toBe(0);
            expect(retry.stdout).toContain("FAIL(failed) → RETRY PASS");
            for (const attempts of [[], [fail], [pass, pass], [{ ...pass, status: "skipped" }]]) {
                changes.push(cases({ attempts }));
            }
        }
        try {
            for (const change of changes) {
                fs.writeFileSync(file, JSON.stringify({ ...original, ...change }));
                expect(verify().status, JSON.stringify(change)).toBe(1);
            }
        } finally {
            fs.writeFileSync(file, JSON.stringify(original));
        }
    }
});

it("fails closed without an execution report and names the missing cases", () => {
    const file = path.join(dir, "execution.json");
    const original = fs.readFileSync(file);
    try {
        fs.unlinkSync(file);
        const result = verify();
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('ABSENT ["","native.spec.ts",4,"selected');
    } finally {
        fs.writeFileSync(file, original);
    }
});

it("keeps the ordinary onprem branch and both selections wired to one execution", () => {
    const workflow = parse(fs.readFileSync(path.join(root, ".github/workflows/ci-test-e2e.yml"), "utf8"));
    const steps = workflow.jobs["e2e-test"].steps;
    const run = steps.find((step: { id: string; }) => step.id === "tests").run;
    expect(run).toContain("set -euo pipefail");
    expect(run).toContain(
        'PW_EVIDENCE_CHECKOUT="${{ steps.checkout.outputs.commit }}" scripts/test-onprem-client.sh 2>&1 | tee',
    );
    const wrapper = fs.readFileSync(path.join(root, "scripts/test-onprem-client.sh"), "utf8");
    expect(wrapper).toContain('selection=(--config playwright.onprem.config.ts "$@")');
    expect(wrapper.match(/^PW_EVIDENCE_PHASE=.*$/gm)).toEqual([
        'PW_EVIDENCE_PHASE=collection npx playwright test "${selection[@]}" --list --reporter="$reporter"',
        'PW_EVIDENCE_PHASE=execution npx playwright test "${selection[@]}" --reporter="list,$reporter" || status=$?',
    ]);
});
