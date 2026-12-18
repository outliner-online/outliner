/** @feature ENV-5921b0ad
 * Source: docs/dev-features/env-direct-runner-os-acquisition-5921b0ad.yaml
 * Real APT/dpkg/browser tests in disposable Ubuntu containers; no command mocks.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
    checkScenario,
    fixtureImage,
    journal,
    provisioningFailure,
    provisioningTime,
    record,
    recordAcquisition,
    recordExit,
    verifyFixture,
} from "./fixtures/direct-runner-os/diagnostics";
import groups from "./fixtures/direct-runner-os/groups.json";

const root = fileURLToPath(new URL("../../", import.meta.url));
const image = process.env.DIRECT_RUNNER_OS_PREBUILT_IMAGE ?? `outliner-direct-os-regression:${process.pid}`;
const owner = randomUUID().slice(0, 8);
const allScenarios = groups.flatMap(group => Object.keys(group));
const requestedScenarios = process.env.DIRECT_RUNNER_OS_SCENARIOS?.split(",");
if (requestedScenarios?.some(scenario => !allScenarios.includes(scenario))) {
    throw new Error("DIRECT_RUNNER_OS_SCENARIOS contains an unknown scenario");
}
const scenarios = requestedScenarios ?? allScenarios;
const enabled = new Set(scenarios);
if (enabled.size !== scenarios.length) throw new Error("Duplicate direct-runner scenario");
const label = process.env.DIRECT_RUNNER_OS_OWNER;
const ownership = label ? ["--label", "outliner.direct-os=" + label] : [];

// Only these adjacent cases intentionally wait out the same 150s first mirror.
// Their separate containers, sources and independent clocks allow that wait to overlap.
const overlap = new Set(["observed-total-failure-no-legacy", "observed-partial-fallback"]);
function scenarioTest(selection: string, scenario = selection) {
    const register = !enabled.has(selection) ? test.skip : journal && overlap.has(selection) ? test.concurrent : test;
    return (title: string, check: () => Promise<void>, timeout: number) =>
        register(title, () => checkScenario(scenario, check), timeout);
}
const microsoftControls = {
    "microsoft-input-missing": "missing signed index ubuntu/dists/resolute/main/binary-amd64/Packages.gz",
    "microsoft-input-corrupt": "signed index digest mismatch ubuntu/dists/resolute/main/binary-amd64/Packages.gz",
    "microsoft-input-expired": "is expired",
};
const microsoftCase = "microsoft-unrelated-403";
const offlineCases = new Set([microsoftCase, ...Object.keys(microsoftControls)]);
const negative = "nonroot-unavailable";
const preparedContainers = new Set<string>();
const containerName = (scenario: string) => `outliner-direct-os-${process.pid}-${owner}-${scenario}`;
let buildContext: string | undefined;
const output = (result: ReturnType<typeof spawnSync>) => `${result.stdout ?? ""}${result.stderr ?? ""}`;
const builder = join(root, "scripts/tests/fixtures/direct-runner-os/build-fixture.sh");
const suppliedProvisioningDeadline = process.env.DIRECT_RUNNER_OS_PROVISIONING_DEADLINE_NS;
const failureControlTimeoutMs = 30_000;
const provisioningDeadline = suppliedProvisioningDeadline
    ? BigInt(suppliedProvisioningDeadline)
    : process.hrtime.bigint() + 900_000_000_000n;

function remainingProvisioning(): number {
    return provisioningTime(provisioningDeadline);
}

function expectNoScenarioContainers(): void {
    const listed = spawnSync("docker", [
        "ps",
        "--all",
        "--filter",
        `name=outliner-direct-os-${process.pid}-${owner}-`,
        "--format",
        "{{.Names}}",
    ], { encoding: "utf8", timeout: 10000 });
    expect(listed.error, output(listed)).toBeUndefined();
    expect(listed.status, output(listed)).toBe(0);
    expect(listed.stdout.trim(), "A failed fixture build must not start a scenario container").toBe("");
}

beforeAll(() => {
    record("group", "preflight");
    remainingProvisioning();
    const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 10000 });
    expect(docker.error, "Docker control is required; this suite must never silently skip").toBeUndefined();
    expect(docker.status, output(docker)).toBe(0);

    // Negative control at the real provisioning boundary: the actual builder
    // must propagate a native failure before any scenario container can start.
    const suppliedFailureContext = process.env.DIRECT_RUNNER_OS_FAILURE_CONTROL_CONTEXT;
    const failingContext = suppliedFailureContext ?? mkdtempSync(join(tmpdir(), "direct-runner-os-failing-"));
    if (!suppliedFailureContext) {
        writeFileSync(join(failingContext, "Dockerfile"), "FROM scratch\nCOPY absent-file /must-not-exist\n");
    }
    try {
        const controlArguments = suppliedFailureContext ? ["--network", "host", "--no-cache"] : [];
        const remainingProvisioningMs = remainingProvisioning();
        const provisioningDeadlineIsTighter = remainingProvisioningMs <= failureControlTimeoutMs;
        const failedBuild = spawnSync("bash", [builder, `${image}-failure-control`, failingContext,
            ...controlArguments], {
            cwd: root,
            encoding: "utf8",
            timeout: Math.min(failureControlTimeoutMs, remainingProvisioningMs),
            maxBuffer: 5 * 1024 * 1024,
        });
        if ((failedBuild.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
            expectNoScenarioContainers();
            if (provisioningDeadlineIsTighter) {
                provisioningFailure("provisioning-deadline",
                    "Fixture provisioning deadline exceeded during the failure-control build");
            }
            provisioningFailure("failure-control-timeout", "Failure-control build exceeded its 30000ms local timeout");
        }
        expect(failedBuild.error, output(failedBuild)).toBeUndefined();
        expect(failedBuild.status, output(failedBuild)).not.toBe(0);
        expectNoScenarioContainers();
    } finally {
        if (!suppliedFailureContext) rmSync(failingContext, { recursive: true, force: true });
    }

    let scenarioImage = image;
    if (process.env.DIRECT_RUNNER_OS_PREBUILT_IMAGE) {
        const inspect = spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
            encoding: "utf8",
            timeout: Math.min(10000, remainingProvisioning()),
        });
        remainingProvisioning();
        scenarioImage = fixtureImage(inspect.status, inspect.stdout);
        // Pin every create to the same immutable image checked against this checkout.
        record("group", "verify");
        const check = containerName("verify");
        try {
            const verified = spawnSync("docker", [
                "run",
                "--rm",
                "--name",
                check,
                ...ownership,
                "--network",
                "none",
                "-v",
                `${join(root, "scripts")}:/fixture/scripts:ro`,
                "-v",
                `${join(root, "client/package-lock.json")}:/checkout-lock.json:ro`,
                "--entrypoint",
                "node",
                scenarioImage,
                "/fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs",
                "verify",
                "/checkout-lock.json",
            ], { encoding: "utf8", timeout: remainingProvisioning() });
            remainingProvisioning();
            verifyFixture(verified.status, verified.stdout);
            console.log("Fixture cache compatible", scenarioImage);
        } finally {
            spawnSync("docker", ["rm", "-f", check], { timeout: 10000 });
        }
    } else {
        buildContext = mkdtempSync(join(tmpdir(), "direct-runner-os-"));
        mkdirSync(join(buildContext, "client"));
        copyFileSync(join(root, "client/package-lock.json"), join(buildContext, "client/package-lock.json"));
        copyFileSync(join(root, "scripts/tests/fixtures/direct-runner-os/Dockerfile"),
            join(buildContext, "Dockerfile"));
        cpSync(join(root, "scripts"), join(buildContext, "scripts"), {
            recursive: true,
            filter: source => !source.split("/").includes("node_modules"),
        });
        // Honor a managed environment's trusted CA without disabling TLS checks.
        const ca = process.env.NODE_EXTRA_CA_CERTS;
        const trust = ca ? ["--secret", `id=environment-ca,src=${ca}`] : [];
        const build = spawnSync("bash", [
            builder,
            image,
            buildContext,
            ...trust,
        ], {
            cwd: root,
            encoding: "utf8",
            timeout: remainingProvisioning(),
            maxBuffer: 20 * 1024 * 1024,
        });
        console.log(output(build));
        expect(build.error).toBeUndefined();
        expect(build.status).toBe(0);
        expect(output(build)).toContain("fixture-build cache=local-default");
    }
    const cases = enabled.has(microsoftCase) ? [...scenarios, ...Object.keys(microsoftControls)] : [...scenarios];
    if (enabled.has("nonroot-success")) cases.push(negative);
    for (const scenario of cases) {
        const name = containerName(scenario);
        record(scenario, "create");
        preparedContainers.add(name); // Reclaim our uniquely named partial create on failure, too.
        const created = spawnSync("docker", [
            "create",
            ...ownership,
            "--rm",
            ...(offlineCases.has(scenario) ? ["--network", "none"] : []),
            "--name",
            name,
            "-v",
            `${join(root, "scripts")}:/source/scripts:ro`,
            scenarioImage,
            "bash",
            "/source/scripts/tests/fixtures/direct-runner-os/run-case.sh",
            scenario,
        ], { encoding: "utf8", timeout: remainingProvisioning(), maxBuffer: 1024 * 1024 });
        if ((created.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
            provisioningFailure("provisioning-deadline", "Fixture provisioning deadline exceeded during create");
        }
        expect(created.error, output(created)).toBeUndefined();
        expect(created.status, output(created)).toBe(0);
    }
    remainingProvisioning();
}, 920000);

afterAll(() => {
    record("group", "cleanup");
    let cleanup: ReturnType<typeof spawnSync> | undefined;
    try {
        if (preparedContainers.size) {
            cleanup = spawnSync("docker", ["rm", "-f", ...preparedContainers], { timeout: 10000 });
        }
    } finally {
        try {
            if (buildContext) rmSync(buildContext, { recursive: true, force: true });
        } finally {
            if (!process.env.DIRECT_RUNNER_OS_PREBUILT_IMAGE) {
                spawnSync("docker", ["image", "rm", "-f", image], { encoding: "utf8", timeout: 30000 });
            }
        }
    }
    if (cleanup) {
        expect(cleanup.error, "Unstarted fixture cleanup must complete").toBeUndefined();
        expect(cleanup.status).toBe(0);
        for (const name of offlineCases) {
            expect(preparedContainers.has(containerName(name)), "Skipped Microsoft case " + name).toBe(false);
        }
    }
});

async function run(scenario: string, limit: number) {
    const name = containerName(scenario);
    expect(preparedContainers.delete(name), "Each case requires its own fresh, unused container").toBe(true);
    record(scenario, "start");
    const started = performance.now();
    const child = spawn("docker", ["start", "--attach", name], { timeout: limit, killSignal: "SIGKILL" });
    child.stdin.end();
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let error: Error | undefined;
    child.on("error", cause => error = cause);
    for (const stream of [child.stdout, child.stderr]) {
        const chunks = stream === child.stdout ? stdout : stderr;
        stream.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes <= 20 * 1024 * 1024) chunks.push(chunk);
            else {
                error = new Error("Docker output exceeded limit");
                child.kill("SIGKILL");
            }
        });
        if (journal) {
            createInterface({ input: stream }).on("line", line => {
                if (scenario === "nonroot-success" || scenario === negative) recordAcquisition(scenario, line);
                const phase = /^(?:Direct-runner stage: |APT-MIRROR stage=)([a-z-]+)(?: |$)/.exec(line)?.[1];
                if (phase && !line.includes(" exit=")) record(scenario, phase);
                if (line.startsWith("PREPARED_PUBLIC_WARMUP_UNAVAILABLE ")) record(scenario, "offline-install");
                if (line.startsWith("PREPARED_BROWSER_EXECUTED ")) record(scenario, "browser");
            });
        }
    }
    const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; }>(resolve =>
        child.once("close", (status, signal) => resolve({ status, signal }))
    );
    const elapsed = performance.now() - started;
    const log = Buffer.concat([...stdout, ...stderr]).toString();
    recordExit(scenario, result.status, log, Math.round(elapsed));
    if (!journal && (scenario === "nonroot-success" || scenario === negative)) {
        console.log(scenario, Math.round(elapsed), result.status);
    } else if (!journal) console.log(`${scenario}: elapsed=${elapsed}ms exit=${result.status}\n${log}`);
    if (error || result.status !== 0) {
        spawnSync("docker", ["rm", "-f", name], { timeout: 10000, killSignal: "SIGKILL" });
    }
    expect(error, "Independent outer harness must not terminate the acquisition").toBeUndefined();
    expect(result.signal).toBeNull();
    return { result, elapsed, log };
}

scenarioTest("success")("required packages are acquired and an independent browser actually executes", async () => {
    const { result, elapsed, log } = await run("success", 650000);
    expect(result.status).toBe(0);
    expect(elapsed).toBeLessThan(610000);
    expect(log).toContain("stage=ready exit=0");
    expect(log).toContain("INDEPENDENT_BROWSER_EXECUTED");
}, 660000);

scenarioTest("observed-layout-failover")("observed runner layout uses authenticated failover and executes Firefox",
    async () => {
        const { result, elapsed, log } = await run("observed-layout-failover", 650000);
        expect(result.status).toBe(0);
        expect(log).toContain("PREPARED_INPUTS_VERIFIED");
        expect(log).toContain("PREPARED_PUBLIC_WARMUP_UNAVAILABLE native-exit=100");
        expect(log).toContain('PREPARED_BROWSER_EXECUTED {"browser":"firefox"');
        expect(log).toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("APT-MIRROR stage=download-retry exit=0");
        expect(log).toContain("OBSERVED_FAILOVER_FIREFOX_EXECUTED");
    }, 660000);

scenarioTest("observed-azure-layout-failover")(
    "the authoritative Azure layout reacquires Chromium fonts and launches Chromium",
    async () => {
        const { result, elapsed, log } = await run("observed-azure-layout-failover", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("AZURE_REQUIRED_PACKAGES_ABSENT");
        expect(log).toContain("APT-MIRROR profile=azure-resolute-priority1");
        expect(log).toContain("OBSERVED_FIRST_MIRROR_PACKAGE_STALL");
        expect(log).toContain("APT-MIRROR stage=download-retry exit=0");
        expect(log).toContain("AZURE_FAILOVER_CHROMIUM_EXECUTED");
        expect(log.match(/APT-MIRROR stage=install-no-download exit=0/g)).toHaveLength(1);
    },
    660000,
);
scenarioTest("observed-azure-total-failure")(
    "Azure exhaustion cannot install required fonts or claim Chromium readiness",
    async () => {
        const { result, elapsed, log } = await run("observed-azure-total-failure", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toMatch(/AZURE_TOTAL_FAILURE_VERIFIED exit=(100|124)/);
        expect(log).toContain("OBSERVED_ALTERNATIVE_BLOCKED");
        const negativeLog = log.split("AZURE_REQUIRED_PACKAGES_ABSENT")[1];
        expect(negativeLog).not.toContain("stage=install-no-download");
        expect(negativeLog).not.toContain('status":"launched');
        expect(negativeLog).not.toContain("Direct-runner stage: ready");
    },
    660000,
);
scenarioTest("observed-azure-security-unavailable")(
    "Azure required security index failure cannot enter download or readiness",
    async () => {
        const { result, elapsed, log } = await run("observed-azure-security-unavailable", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toMatch(/AZURE_SECURITY_SOURCE_FAILURE_VERIFIED exit=(100|124)/);
        expect(log).toContain("OBSERVED_SECURITY_BLOCKED");
        expect(log).not.toContain("APT-MIRROR stage=download-first");
        expect(log).not.toContain("APT-MIRROR stage=retry-update");
        expect(log).not.toContain("Direct-runner stage: ready");
    },
    660000,
);
scenarioTest("observed-azure-unsafe-rejected")(
    "Azure unsafe field spellings are rejected before acquisition",
    async () => {
        const { result, log } = await run("observed-azure-unsafe-rejected", 650000);
        expect(result.status).toBe(0);
        expect(log).toContain("AZURE_UNSAFE_SOURCE_REJECTED cases=8");
        expect(log).not.toContain("APT-MIRROR stage=");
        expect(log).not.toContain("Direct-runner stage: ready");
    },
    660000,
);

scenarioTest("observed-lookalike-rejected")("observed lookalike stays on bounded legacy setup without mirror failover",
    async () => {
        const { result, elapsed, log } = await run("observed-lookalike-rejected", 650000);
        expect(result.status).toBe(0);
        expect(log).toContain("PREPARED_INPUTS_VERIFIED");
        expect(log).toContain("PREPARED_PUBLIC_WARMUP_UNAVAILABLE native-exit=100");
        expect(log).toContain('PREPARED_BROWSER_EXECUTED {"browser":"firefox"');
        expect(log).toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("profile=unsupported reason=unsupported-suite-source-layout");
        expect(log).toContain("OBSERVED_LOOKALIKE_LEGACY_ONLY");
        expect(log).not.toContain("APT-MIRROR stage=download-retry");
    }, 660000);

scenarioTest("observed-unsafe-rejected")("observed unsafe metadata fails before legacy acquisition or readiness",
    async () => {
        const { result, elapsed, log } = await run("observed-unsafe-rejected", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("APT-MIRROR unsafe source; refusing acquisition");
        expect(log).toContain("OBSERVED_UNSAFE_REJECTED");
        expect(log).not.toContain("runner-setup archive-unavailable");
        expect(log).not.toContain("APT mirror profile unsupported/target absent; using existing setup.");
        expect(log).not.toContain("Direct-runner stage: ready");
    }, 660000);

scenarioTest("observed-total-failure-no-legacy")(
    "observed layout total transport failure cannot enter legacy or readiness",
    async () => {
        const { result, elapsed, log } = await run("observed-total-failure-no-legacy", 650000);
        expect(result.status).toBe(0);
        expect(log).toContain("PREPARED_INPUTS_VERIFIED");
        expect(log).toContain("PREPARED_PUBLIC_WARMUP_UNAVAILABLE native-exit=100");
        expect(log).toContain('PREPARED_BROWSER_EXECUTED {"browser":"firefox"');
        expect(log).toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
        expect(elapsed).toBeLessThan(610000);
        expect(log).toMatch(/OBSERVED_TOTAL_FAILURE_VERIFIED exit=(100|124)/);
        expect(log).toContain("OBSERVED_ALTERNATIVE_BLOCKED");
        expect(log).toContain("runner-setup archive-unavailable stage=retry-update");
        expect(log).toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
        expect(log).toContain("OBSERVED_TOTAL_FAILURE_CONTROL_COMPLETE");
        expect(log).toContain("OUTAGE_FORBIDDEN_OUTCOME_NEGATIVE_CONTROL");
        expect(log).toContain("OUTAGE_FAILED_INSTALL_NEGATIVE_CONTROL");
        const negativeLog = log.split("OBSERVED_TOTAL_FAILURE_CONTROL_COMPLETE")[1];
        expect(negativeLog).not.toContain("Direct-runner stage: apt-install");
        expect(negativeLog).not.toContain("APT-MIRROR stage=install-no-download");
        expect(negativeLog).not.toContain("OBSERVED_FAILOVER_FIREFOX_EXECUTED");
        expect(negativeLog).not.toContain("PREPARED_BROWSER_EXECUTED");
        expect(negativeLog).not.toContain("Direct-runner stage: ready");
        expect(negativeLog).not.toContain("Direct-runner stage: playwright-install-deps");
        expect(negativeLog).not.toContain("APT mirror profile unsupported/target absent; using existing setup.");
    },
    660000,
);

scenarioTest("observed-partial-fallback")(
    "an optional backports refusal remains a partial native failure",
    async () => {
        const { result, elapsed, log } = await run("observed-partial-fallback", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("OBSERVED_PARTIAL_FALLBACK_RETAINED_NATIVE_FAILURE");
        expect(log).toContain("PARTIAL_REQUIRED_SOURCE_DISTINCTION_VERIFIED");
        expect(log).toContain("PARTIAL_ALTERNATIVE_BACKPORTS_503");
        expect(log).toContain("stage=retry-update exit=100");
        expect(log).toContain("resolute-backports/InRelease");
        const outcome = log.split("OBSERVED_PARTIAL_FALLBACK_CONTROL_COMPLETE")[1];
        expect(outcome).not.toContain("runner-setup archive-unavailable");
        expect(outcome).not.toContain("APT-MIRROR stage=install-no-download");
        expect(outcome).not.toContain("Direct-runner stage: ready");
    },
    660000,
);

scenarioTest("observed-base-only-fallback")(
    "a satisfiable signed base-only transaction keeps an updates refusal unclassified",
    async () => {
        const { result, elapsed, log } = await run("observed-base-only-fallback", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
        expect(log).toContain("BASE_ONLY_REQUIRED_TRANSACTION_VERIFIED");
        expect(log).toMatch(/BASE_ONLY_NATIVE_TRANSACTION Inst lsof .*\/resolute /);
        expect(log).toContain("BASE_ONLY_REQUIRED_PACKAGE_STILL_MISSING");
        expect(log).toContain("PARTIAL_ALTERNATIVE_UPDATES_503");
        expect(log).toContain("PARTIAL_REQUIRED_SOURCE_DISTINCTION_VERIFIED");
        expect(log).toContain("OBSERVED_PARTIAL_FALLBACK_RETAINED_NATIVE_FAILURE");
        expect(log).toContain("stage=retry-update exit=100");
        expect(log).toContain("resolute-updates/InRelease");
        const outcome = log.split("BASE_ONLY_REQUIRED_PACKAGE_STILL_MISSING")[1];
        expect(outcome).not.toContain("runner-setup archive-unavailable");
        expect(outcome).not.toContain("APT-MIRROR stage=install-no-download");
        expect(outcome).not.toContain("Direct-runner stage: ready");
    },
    660000,
);

for (const scenario of ["observed-west-primary-ready", "observed-west-failover"]) {
    scenarioTest(scenario)("captured west source acquires missing bytes and hands off to Firefox: " + scenario,
        async () => {
            const { result, elapsed, log } = await run(scenario, 650000);
            expect(result.status).toBe(0);
            expect(elapsed).toBeLessThan(610000);
            expect(log).toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
            expect(log).toContain("WEST_CAPTURED_LAYOUT_VERIFIED");
            expect(log).toContain("APT-MIRROR profile=west-resolute-priority1 ");
            expect(log).toContain("WEST_HOST_SOURCES_AND_KEYRING_UNCHANGED");
            expect(log).toContain("WEST_FIREFOX_TEST_HANDOFF_EXECUTED");
            expect(log.match(/APT-MIRROR stage=install-no-download exit=0/g)).toHaveLength(1);
            if (scenario === "observed-west-primary-ready") {
                expect(log).toContain("WEST_PRIMARY_NATIVE_BYTES_INSTALLED_WITHOUT_RETRY");
                expect(log).not.toMatch(/APT-MIRROR stage=(retry-update|download-retry)/);
            } else {
                expect(log).toContain("WEST_CONFIGURED_CANDIDATE_NATIVE_BYTES_INSTALLED");
                expect(log).toContain("APT-MIRROR stage=download-first exit=124");
                expect(log.match(/APT-MIRROR stage=download-retry exit=0/g)).toHaveLength(1);
                expect(log).toMatch(/https:\/\/archive.ubuntu.com\/ubuntu.*lsof/);
            }
        }, 660000);
}

for (const scenario of [
    "observed-west-failed-candidate",
    "observed-west-missing-candidate",
    "observed-west-unsuitable-candidate",
]) {
    scenarioTest(scenario)("captured west source cannot reach Firefox without a usable candidate: " + scenario,
        async () => {
            const shortControl = scenario !== "observed-west-failed-candidate";
            const { result, elapsed, log } = await run(scenario, shortControl ? 240000 : 650000);
            expect(result.status).toBe(0);
            expect(elapsed).toBeLessThan(shortControl ? 230000 : 610000);
            expect(log).toContain("WEST_CAPTURED_LAYOUT_VERIFIED");
            expect(log).toContain("WEST_HOST_SOURCES_AND_KEYRING_UNCHANGED");
            expect(log).toContain("WEST_REQUIRED_PACKAGE_MISSING_NO_FIREFOX scenario=" + scenario);
            if (shortControl) {
                expect(log).toContain("WEST_NEGATIVE_TEST_ONLY_BUDGET_SECONDS=120");
                expect(log).toContain("WEST_INELIGIBLE_CANDIDATE_NATIVE_FAILURE scenario=" + scenario + " exit=124");
                expect(log).toMatch(/Direct-runner setup outcome: .*exit=124 .*aggregate-budget=120s/);
                expect(log).not.toContain("APT-MIRROR stage=download-retry");
            } else {
                expect(log).toContain("WEST_FAILED_CANDIDATE_NATIVE_FAILURE");
                expect(log).toContain("APT-MIRROR stage=retry-update exit=100");
            }
            const outcome = log.split("WEST_SETUP_CONTROL_COMPLETE")[1];
            expect(outcome).not.toContain("Direct-runner stage: ready");
            expect(outcome).not.toContain("WEST_FIREFOX_TEST_HANDOFF_EXECUTED");
            expect(outcome).not.toContain('"browserEngine":"firefox"');
            expect(outcome).not.toContain("APT-MIRROR stage=install-no-download");
        }, 660000);
}

for (const [scenario, reason] of Object.entries(microsoftControls)) {
    scenarioTest(microsoftCase, scenario)(scenario + " fails during Ubuntu admission", async () => {
        const { result, log } = await run(scenario, 60000);
        expect(result.status).toBe(80);
        expect(log).toContain("FIXTURE_PROVISIONING_FAILURE");
        expect(log).toContain(reason);
        expect(log).not.toMatch(
            /UBUNTU_SIGNED_SNAPSHOT_PREPARED|MICROSOFT_BEHAVIOR_BEGIN|proof=microsoft-source-independence/,
        );
        expect(log).not.toMatch(/MICROSOFT_UNRELATED_|stage=ready|"status":"launched"/);
    }, 65000);
}

scenarioTest("microsoft-unrelated-403")(
    "a proven unrelated Microsoft 403 is excluded only from private package resolution",
    async () => {
        const { result, elapsed, log } = await run("microsoft-unrelated-403", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("proof=microsoft-source-independence status=established");
        expect(log).toContain("LEADING_VIRTUAL ");
        expect(log).toContain("INSTALLED_SELECTED_PROVIDER ");
        expect(log).toContain("PROVIDER_ABSENT_FROM_TRANSACTION ");
        expect(log).toMatch(/UNRELATED_TRANSACTION (Inst|Conf|Remv) /);
        expect(log).toContain(
            "MICROSOFT_PHASE_PREREQUISITES phase=overlap package=lsof-missing source=observed catalog=prepared",
        );
        expect(log).toContain(
            "MICROSOFT_PHASE_PREREQUISITES phase=stale-catalog package=lsof-missing source=observed catalog=prepared",
        );
        expect(log).toContain(
            "MICROSOFT_PHASE_PREREQUISITES phase=unrelated-source package=lsof-missing source=observed catalog=prepared",
        );
        expect(log).toContain("MICROSOFT_UNPROVEN_403_REJECTED");
        expect(log).toContain("MICROSOFT_STALE_403_REJECTED");
        expect(log).toContain("MICROSOFT_OVERLAP_FORBIDDEN_READY_REJECTED");
        expect(log).toContain("MICROSOFT_STALE_FORBIDDEN_OUTCOMES_REJECTED");
        expect(log).toContain("MICROSOFT_STALE_GENERIC_FAILURE_REJECTED");
        expect(log).toContain("MICROSOFT_UNRELATED_FIREFOX_LAUNCHED");
        expect(log).toMatch(/UBUNTU_SIGNED_SNAPSHOT_PREPARED\s+MICROSOFT_BEHAVIOR_BEGIN/);
        expect(log).toContain("MICROSOFT_UNRELATED_LSOF_ACQUIRED_INSTALLED");
        expect(log).toContain("proof=microsoft-source-independence status=started trigger=observed-403");
        expect(log).toContain("MICROSOFT_PUBLIC_INDEX_ACQUISITION_DISABLED");
        expect(log).toContain("UBUNTU_SNAPSHOT_REQUEST status=200 path=/ubuntu/dists/");
        expect(log).toContain("MICROSOFT_UNRELATED_403_READY");
        expect(log).toContain("stage=ready exit=0");
    },
    660000,
);

scenarioTest("microsoft-only-no-ubuntu")(
    "a usable third-party index cannot trigger repeated installs without an Ubuntu archive",
    async () => {
        const { result, elapsed, log } = await run("microsoft-only-no-ubuntu", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("MICROSOFT_ONLY_ARCHIVE_UNAVAILABLE exit=79");
        expect(log).toContain("Required OS package is not installed: lsof");
        expect(log).toContain("archive-unavailable stage=legacy-ubuntu-index-preflight");
        expect(log).toContain("microsoft-fixture-only");
        expect(log).toContain("MICROSOFT_ONLY_CONTROL_COMPLETE");
        const negativeLog = log.split("MICROSOFT_ONLY_CONTROL_COMPLETE")[1];
        expect(negativeLog).not.toContain("Direct-runner stage: apt-install");
        expect(negativeLog).not.toContain("Direct-runner stage: ready");
    },
    660000,
);

scenarioTest("install-failure")(
    "a native installation failure retains its diagnostic and is not an archive outage",
    async () => {
        const { result, elapsed, log } = await run("install-failure", 650000);
        expect(result.status).toBe(0);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("UNRELATED_INSTALL_FAILURE_VERIFIED exit=100");
        expect(log).toContain("FIXTURE_UNRELATED_INSTALL_FAILURE");
        expect(log).toContain("APT-MIRROR stage=install-no-download exit=100");
        expect(log).toContain("INSTALL_FAILURE_CONTROL_COMPLETE");
        const negativeLog = log.split("INSTALL_FAILURE_CONTROL_COMPLETE")[1];
        expect(negativeLog).not.toContain("runner-setup archive-unavailable");
        expect(negativeLog).not.toContain("Direct-runner stage: ready");
    },
    660000,
);

for (const scenario of ["unavailable", "slow"]) {
    scenarioTest(scenario)(`${scenario} sources fail inside the aggregate deadline with APT evidence`, async () => {
        const { result, elapsed, log } = await run(scenario, 30000);
        expect(result.status).not.toBeNull();
        expect(result.status).not.toBe(0);
        expect(elapsed).toBeLessThan(18000); // 15s aggregate + container scheduling overhead
        expect(log).toContain("REQUIRED_PACKAGE_PRECONDITION_MISSING lsof");
        expect(log).toContain("127.0.0.1");
        expect(log).not.toContain("runner-setup archive-unavailable");
        expect(log).not.toContain("Direct-runner stage: apt-install");
        expect(log).not.toContain("Direct-runner stage: playwright-install-deps");
        expect(log).not.toContain("Direct-runner stage: playwright-browser");
        expect(log).not.toContain("Direct-runner stage: ready");
        expect(log).not.toContain("INDEPENDENT_BROWSER_EXECUTED");
        expect(log).not.toContain("OBSERVED_FAILOVER_FIREFOX_EXECUTED");
        if (scenario === "slow") {
            expect(elapsed).toBeGreaterThanOrEqual(9500);
            expect([124, 137]).toContain(result.status);
            expect(log).toMatch(/stage=apt-update exit=(124|137)/);
            expect(log).toContain("SLOW_SOURCE_REQUEST");
        } else {
            expect(result.status).toBe(100);
            expect(log).toContain("stage=apt-update exit=100");
            expect(log).toMatch(/Failed to fetch|Could not connect|Connection refused/);
        }
    }, 40000);
}

scenarioTest("missing")("a real warm browser cache cannot hide a removed required dependency", async () => {
    const { result, elapsed, log } = await run("missing", 650000);
    expect(result.status).toBe(1);
    expect(elapsed).toBeLessThan(610000);
    expect(log).toContain("PREPARED_INPUTS_VERIFIED");
    expect(log).toContain('PREPARED_BROWSER_EXECUTED {"browser":"chromium"');
    expect(log.indexOf("PREPARED_BROWSER_EXECUTED")).toBeLessThan(log.indexOf("MISSING_DEPENDENCY_CONTROL"));
    expect(log).not.toContain("Downloading Chromium");
    const negativeLog = log.split("MISSING_DEPENDENCY_CONTROL")[1];
    expect(negativeLog).toContain("Direct-runner stage: apt-install");
    expect(negativeLog).toContain("Setting up lsof");
    expect(negativeLog.match(/Required OS package is not installed: lsof/g)?.length).toBeGreaterThanOrEqual(2);
    expect(negativeLog).toContain("Direct-runner setup outcome: stage=verify-required-packages");
    expect(negativeLog).not.toContain("runner-setup archive-unavailable");
    expect(negativeLog).not.toContain("stage=ready");
}, 660000);

scenarioTest("nonroot-success", negative)("a missing signed pool object stops nonroot installation", async () => {
    const { result, elapsed, log } = await run(negative, 650000);
    expect(result.status).toBe(100);
    expect(elapsed).toBeLessThan(610000);
    expect(log).toContain("APT-MIRROR legacy-preflight=usable-ubuntu-index");
    expect(log).toContain("Direct-runner setup outcome: stage=apt-install");
    expect(log).toMatch(/UBUNTU_SNAPSHOT_REQUEST status=503 path=\/ubuntu\/pool\/.*\/lsof_.*\.deb/);
    expect(log).not.toMatch(/stage=ready|stage: ready|playwright-browser|INDEPENDENT_NONROOT|"status":"launched"/);
}, 660000);

scenarioTest("nonroot-success")("a nonroot runner retains its own cache and executes the locked Firefox", async () => {
    const { result, elapsed, log } = await run("nonroot-success", 650000);
    expect(result.status).toBe(0);
    expect(elapsed).toBeLessThan(610000);
    expect(log).toContain("stage=ready exit=0");
    expect(log).toContain("NONROOT_COLD_INSTALL");
    expect(log).toContain("APT-MIRROR legacy-preflight=usable-ubuntu-index");
    expect(log).toContain("Direct-runner stage: apt-install");
    expect(log).toMatch(/UBUNTU_SNAPSHOT_REQUEST status=200 path=\/ubuntu\/pool\/.*\/lsof_.*\.deb/);
    expect(log).toContain("Setting up lsof");
    expect(log).toContain("NONROOT_PACKAGES_VERIFIED");
    expect(log).toMatch(/"browserEngine":"firefox".*"status":"launched"/);
    const proof = /^INDEPENDENT_NONROOT_FIREFOX_EXECUTED ([1-9]\d*) ([1-9]\d*) ([1-9]\d*) ([1-9]\d*)$/m.exec(log);
    expect(proof).toBeTruthy();
    const [, uid, owner, revision, locked] = proof!;
    expect(uid).toBe(owner);
    expect(revision).toBe(locked);
    record("nonroot-success", "authenticated", undefined, undefined, {
        uid: Number(uid),
        owner: Number(owner),
        revision: Number(revision),
        locked: Number(locked),
    });
}, 660000);

scenarioTest("nonroot-playwright-slow")(
    "nonroot Playwright acquisition closes its tee pipeline and root acquisition within the budget",
    async () => {
        const { result, log } = await run("nonroot-playwright-slow", 850000);
        expect(result.status).toBe(0);
        const record = JSON.parse(log.split("NONROOT_PIPELINE_OUTCOME ")[1].split("\n")[0]);
        expect([124, 137]).toContain(record.exit);
        expect(record.elapsedMs).toBeLessThan(33000);
        expect(record.activeAcquisition).toEqual([]);
    },
    860000,
);

scenarioTest("missing-unusable-browser")(
    "a present but unusable Chromium cache fails before the missing-package control",
    async () => {
        const { result, elapsed, log } = await run("missing-unusable-browser", 650000);
        expect(result.status).toBe(80);
        expect(elapsed).toBeLessThan(610000);
        expect(log).toContain("PREPARED_BROWSER_MADE_UNUSABLE cache-present=true");
        expect(log).toContain("FIXTURE_PROVISIONING_FAILURE prepared browser launch");
        expect(log).not.toContain("MISSING_DEPENDENCY_CONTROL");
        expect(log).not.toContain("PREPARED_BROWSER_EXECUTED");
        expect(log).not.toContain("Downloading Chromium");
        expect(log).not.toContain("Direct-runner stage: ready");
    },
    660000,
);

for (const scenario of ["prepared-inputs-missing", "prepared-inputs-mismatched"]) {
    scenarioTest(scenario)(`${scenario} fails at provisioning before any observed-layout outcome`, async () => {
        const { result, elapsed, log } = await run(scenario, 30000);
        expect(result.status).toBe(80);
        expect(elapsed).toBeLessThan(30000);
        expect(log).toContain("FIXTURE_PROVISIONING_FAILURE prepared inputs missing or invalid");
        expect(log).not.toContain("OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT");
        expect(log).not.toContain("PREPARED_BROWSER_EXECUTED");
        expect(log).not.toContain("Direct-runner stage: ready");
    }, 40000);
}
