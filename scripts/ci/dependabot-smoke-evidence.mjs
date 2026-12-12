import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const base = "dependabot-smoke-evidence";
const source = path.join(base, "source");
const downloaded = path.join(base, "downloaded");
const logName = "dependabot-docker-selection.log";
const receiptName = "identity.json";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const identity = () => {
    const runId = process.env.GITHUB_RUN_ID;
    const runAttempt = process.env.GITHUB_RUN_ATTEMPT;
    if (!/^[1-9]\d*$/.test(runId ?? "") || !/^[1-9]\d*$/.test(runAttempt ?? "")) {
        throw new Error("Updater evidence requires the current native run and attempt");
    }
    return { schema: "outliner.dependabot-smoke/v1", runId, runAttempt };
};

try {
    if (process.argv[2] === "prepare") {
        if (!fs.existsSync(logName) || !fs.lstatSync(logName).isFile()) {
            throw new Error("Updater evidence is missing: no current smoke log");
        }
        const bytes = fs.readFileSync(logName);
        if (bytes.length === 0) throw new Error("Updater evidence is missing: current smoke log is empty");
        const receipt = { ...identity(), sha256: digest(bytes) };
        fs.rmSync(base, { force: true, recursive: true });
        fs.mkdirSync(source, { recursive: true });
        fs.writeFileSync(path.join(source, logName), bytes);
        fs.writeFileSync(path.join(source, receiptName), `${JSON.stringify(receipt)}\n`);
        console.log(`Prepared current-attempt updater evidence for ${receipt.runId}/${receipt.runAttempt}`);
    } else if (process.argv[2] === "select") {
        const recovered = process.env.RECOVERY_UPLOAD_OUTCOME === "success";
        const succeeded = recovered || process.env.INITIAL_UPLOAD_OUTCOME === "success";
        const artifactId = recovered ? process.env.RECOVERY_ARTIFACT_ID : process.env.INITIAL_ARTIFACT_ID;
        if (!succeeded || !/^[1-9]\d*$/.test(artifactId ?? "")) {
            throw new Error("Updater evidence publication failed: no confirmed artifact after bounded recovery");
        }
        if (!process.env.GITHUB_OUTPUT) throw new Error("Missing native artifact selection output");
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `artifact-id=${artifactId}\n`);
        console.log(`Verifying confirmed ${recovered ? "replacement" : "initial"} artifact ${artifactId}`);
    } else if (process.argv[2] === "verify") {
        const expected = JSON.parse(fs.readFileSync(path.join(source, receiptName), "utf8"));
        const received = JSON.parse(fs.readFileSync(path.join(downloaded, receiptName), "utf8"));
        const current = identity();
        if (
            expected.schema !== current.schema || expected.runId !== current.runId
            || expected.runAttempt !== current.runAttempt
            || JSON.stringify(received) !== JSON.stringify(expected)
            || digest(fs.readFileSync(path.join(downloaded, logName))) !== expected.sha256
        ) {
            throw new Error("Updater evidence identity or downloaded log bytes do not match this run attempt");
        }
        console.log(`Verified downloadable updater log for ${current.runId}/${current.runAttempt}`);
    } else {
        throw new Error("Usage: dependabot-smoke-evidence.mjs prepare|select|verify");
    }
} catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
}
