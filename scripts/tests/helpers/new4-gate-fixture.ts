import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dirname, "../../..");

const cases = [
    { file: "new/first.spec.ts", line: 1, titles: ["first"] },
    { file: "new/second.spec.ts", line: 2, titles: ["second"] },
];

export function writeSuccessfulShardArtifact(
    directory: string,
    runId: string,
    commit: string,
    attempt: number,
    index: number,
) {
    const executionId = `${runId}-${attempt}`;
    const logs = path.join(directory, `e2e-artifacts-chromium-new-4-${index}-${executionId}`, "job_logs");
    fs.mkdirSync(logs, { recursive: true });
    const owned = [cases[index - 1]];
    const identify = (test: typeof cases[number]) => ({ ...test, project: "new-4", browser: "chromium" });
    fs.writeFileSync(path.join(logs, `new-4-full-${executionId}.json`), JSON.stringify({
        cases: cases.map(identify),
    }));
    fs.writeFileSync(path.join(logs, `new-4-${index}-expected-${executionId}.json`), JSON.stringify({
        cases: owned.map(identify),
    }));
    fs.writeFileSync(path.join(logs, "execution-context.json"), JSON.stringify({
        browserEngine: "chromium",
        project: "new-4",
        ciShard: `new-4-${index}`,
        executionId,
        commit,
        status: "success",
    }));
    fs.writeFileSync(path.join(logs, `new-4-${index}-execution-${executionId}.json`), JSON.stringify({
        mode: "execution",
        status: "passed",
        engine: "chromium",
        project: "new-4",
        ciShard: `new-4-${index}`,
        shard: `${index}/2`,
        executionId,
        commit,
        cases: owned.map(test => ({ ...test, attempts: [{ retry: 0, status: "passed" }] })),
    }));
}

export function writeAttemptOneArtifacts(directory: string, runId: string, commit: string) {
    for (const index of [1, 2]) {
        writeSuccessfulShardArtifact(directory, runId, commit, 1, index);
    }
}

export function runRequiredCheck(
    directory: string,
    outcomesFile: string,
    runId: string,
    commit: string,
    currentAttempt = 2,
) {
    const workflow = parse(fs.readFileSync(path.join(root, ".github/workflows/ci-test-e2e.yml"), "utf8"));
    const command = workflow.jobs["new-4-complete"].steps.at(-1).run
        .replaceAll("new-4-evidence/outcomes.json", "__OUTCOMES_FILE__")
        .replaceAll("new-4-evidence", JSON.stringify(directory))
        .replaceAll("__OUTCOMES_FILE__", JSON.stringify(outcomesFile))
        .replaceAll('"${{ github.run_id }}"', JSON.stringify(runId))
        .replaceAll('"${{ github.run_attempt }}"', JSON.stringify(String(currentAttempt)))
        .replaceAll('"${{ github.sha }}"', JSON.stringify(commit));
    return spawnSync("bash", ["-c", command], {
        cwd: root,
        env: { ...process.env, COLLECTION_RESULT: "success" },
        encoding: "utf8",
    });
}
