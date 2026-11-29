import process from "node:process";

const scenarios = ["build-failure", "native-smoke-failure", "offline-smoke-failure"];
const repository = required("REPOSITORY");
const headRef = required("HEAD_REF");
const headSha = required("HEAD_SHA");
const parentRunId = required("PARENT_RUN_ID");
const token = required("GH_TOKEN");
const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
};

for (const scenario of scenarios) {
    const verificationToken = `${parentRunId}-${scenario}`;
    await github(`/repos/${repository}/actions/workflows/ci-docker-build.yml/dispatches`, {
        method: "POST",
        body: JSON.stringify({
            ref: headRef,
            inputs: {
                "debug-verification-scenario": scenario,
                "verification-token": verificationToken,
            },
        }),
    });

    const run = await waitForRun(verificationToken);
    if (run.head_sha !== headSha) {
        throw new Error(`${scenario}: dispatched ${run.head_sha}, expected exact head ${headSha}`);
    }
    const completed = await waitForCompletion(run.id);
    if (completed.conclusion !== "failure") {
        throw new Error(`${scenario}: unmasked debug-image gate concluded ${completed.conclusion}, expected failure`);
    }
    console.log(`${scenario}: observed blocking failure in ${completed.html_url}`);
}

async function waitForRun(verificationToken) {
    for (let attempt = 0; attempt < 60; attempt++) {
        const response = await github(
            `/repos/${repository}/actions/workflows/ci-docker-build.yml/runs?event=workflow_dispatch&branch=${
                encodeURIComponent(headRef)
            }&per_page=20`,
        );
        const run = response.workflow_runs.find((candidate) =>
            candidate.display_title === `Docker Build gate ${verificationToken}`
        );
        if (run) return run;
        await delay(2_000);
    }
    throw new Error(`Timed out locating dispatched run ${verificationToken}`);
}

async function waitForCompletion(runId) {
    for (let attempt = 0; attempt < 180; attempt++) {
        const run = await github(`/repos/${repository}/actions/runs/${runId}`);
        if (run.status === "completed") return run;
        await delay(2_000);
    }
    throw new Error(`Timed out waiting for dispatched run ${runId}`);
}

async function github(path, init = {}) {
    const response = await fetch(`https://api.github.com${path}`, { ...init, headers });
    if (response.status === 204) return undefined;
    if (!response.ok) throw new Error(`GitHub API ${response.status}: ${await response.text()}`);
    return response.json();
}

function required(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing ${name}`);
    return value;
}

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
