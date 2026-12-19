#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";

// Application tests continue to run even when these independent controls are
// not relevant. Include shared setup, workflow/action definitions, test
// harnesses and lockfiles conservatively rather than using a truncated API list.
const infrastructurePath =
    /^(?:\.github\/|scripts\/ci\/|scripts\/tests\/|scripts\/(?:common-.*|setup.*|require-java-21|run-env-tests|firebase-cli)\.sh$|(?:client\/|server\/|functions\/|shared\/)?package(?:-lock)?\.json$|\.firebase-tools-version$|firebase\.json$|\.dockerignore$|(?:.*\/)?Dockerfile(?:\.[^/]+)?$|(?:.*\/)?(?:docker-)?compose[^/]*\.ya?ml$)/;
const monitorOnly = /^scripts\/tests\/(?:test_ci_duration_monitor[^/]*\.py$|fixtures\/ci-duration\/)/;
// Follow the real job through bounded Buildx, the ENV runner and its fixture,
// including the mirror controls' shared process supervisor and deadline inputs.
// Consumer workflows (e.g. Native IME) still select the wider suite above.
const acquisitionInputs = [
    /^\.github\/workflows\/ci(?:-infrastructure|-pr-guards|-test-e2e)?\.yml$/,
    /^\.github\/actions\/(?:bounded-buildx|setup-e2e-deps)\//,
    /^scripts\/(?:common-config|common-functions|setup-direct-runner-os|setup|require-java-21|run-env-tests)\.sh$/,
    /^scripts\/ci\/(?:direct-runner-|ubuntu_mirror|mirror-browser-packages|runner-public-apt-evidence|run-bounded-e2e|select-ci-infrastructure|resolve-pr-context|pr-guards|github-rest)/,
    /^scripts\/tests\/(?:fixtures\/(?:direct-runner-os|apt-deadline)\/|test_ubuntu_mirror|test-runner-public-apt-evidence|env-direct-runner-|env-ci-infrastructure-selection-|vitest\.config)/,
    /^(?:client\/|scripts\/|scripts\/tests\/)?(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|\.npmrc|tsconfig\.json)$/,
    /^(?:\.dockerignore|\.gitattributes|client\/\.env\.test)$/,
];
const sha = /^[0-9a-f]{40}$/;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();

function select() {
    const head = git("rev-parse", "HEAD");
    if (head !== process.env.GITHUB_SHA) {
        throw new Error("checked out revision does not match the CI execution");
    }
    let base;
    if (["pull_request", "handoff"].includes(process.env.CI_PR_TRIGGER)) {
        base = process.env.CI_PR_BASE_SHA;
        const prHead = process.env.CI_PR_HEAD_SHA;
        if (!sha.test(prHead ?? "")) throw new Error("missing or invalid PR head");
        if (head !== prHead) {
            const parents = git("rev-list", "--parents", "-n", "1", head).split(" ").slice(1);
            if (
                process.env.CI_PR_TRIGGER !== "pull_request" || parents.length !== 2
                || parents[0] !== base || parents[1] !== prHead
            ) {
                throw new Error("tested merge revision does not match validated PR context");
            }
        }
    } else if (process.env.GITHUB_EVENT_NAME === "push") {
        base = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).before;
    } else {
        return [true, true, "manual or unknown trigger"];
    }
    if (!sha.test(base ?? "") || /^0+$/.test(base)) throw new Error("missing or invalid base commit");
    if (git("cat-file", "-t", base) !== "commit") throw new Error("base is not a commit");
    // Compare complete trees, not the first page of changed files. Disable
    // rename detection so deleting or renaming a relevant path also selects CI.
    const diff = execFileSync("git", ["diff", "--no-ext-diff", "--ignore-submodules=none", "--no-renames",
        "--name-only", "-z", base, "HEAD", "--"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
    });
    if (diff && !diff.endsWith("\0")) throw new Error("incomplete Git path list");
    const names = diff.split("\0").filter(Boolean);
    const relevant = names.find((name) => infrastructurePath.test(name) && !monitorOnly.test(name));
    const acquisition = names.find(name => acquisitionInputs.some(pattern => pattern.test(name)));
    // Keep push behavior unchanged. Only verified PRs and handoffs narrow the job.
    const runAcquisition = process.env.GITHUB_EVENT_NAME === "push" ? Boolean(relevant) : Boolean(acquisition);
    return [Boolean(relevant), runAcquisition, JSON.stringify({ relevant, acquisition })];
}

let result;
try {
    result = select();
} catch (error) {
    // An unavailable or incomplete diff is not evidence of an unrelated change.
    result = [true, true, `conservative fallback: ${error.message}`];
}
const [run, acquisition, reason] = result;
console.log(`CI infrastructure selection: ${run}, acquisition: ${acquisition} (${reason})`);
fs.appendFileSync(process.env.GITHUB_OUTPUT, `run_ci_infrastructure=${run}\nrun_acquisition=${acquisition}\n`);
