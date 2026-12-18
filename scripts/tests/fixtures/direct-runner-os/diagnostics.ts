import { appendFileSync } from "node:fs";

export const journal = process.env.DIRECT_RUNNER_OS_JOURNAL;

export function record(
    scenario: string,
    phase: string,
    status?: number,
    reason?: string,
    evidence?: Record<string, number>,
) {
    if (journal) {
        appendFileSync(journal,
            JSON.stringify({ scenario, phase, status, reason, evidence, time: Math.floor(performance.now()) }) + "\n");
    }
}

export function provisioningFailure(reason: string, message: string): never {
    record("group", "failed", undefined, reason);
    throw new Error(message);
}

export function provisioningTime(deadline: bigint): number {
    const remaining = Number((deadline - process.hrtime.bigint()) / 1_000_000n);
    if (remaining <= 0) provisioningFailure("provisioning-deadline", "Fixture provisioning deadline exceeded");
    return remaining;
}

export function fixtureImage(status: number | null, stdout: string | undefined) {
    const image = stdout?.trim() ?? "";
    if (status !== 0 || !/^sha256:[a-f0-9]{64}$/.test(image)) {
        provisioningFailure("fixture-missing", "Fixture cache missing");
    }
    return image;
}

export function verifyFixture(status: number | null, stdout: string) {
    if (status !== 0 || !stdout.includes("PREPARED_INPUTS_VERIFIED")) {
        provisioningFailure("fixture-incompatible-or-corrupt", "Fixture cache incompatible or corrupt");
    }
}

// Never copy the matched line, arbitrary stderr, or assertion payload into evidence.
function fixtureReason(log: string) {
    if (/^FIXTURE_PROVISIONING_FAILURE offline prerequisite transaction$/m.test(log)) return "offline-prerequisite";
    if (/^FIXTURE_PROVISIONING_FAILURE prepared browser launch$/m.test(log)) return "prepared-browser";
    if (/^FIXTURE_PROVISIONING_FAILURE prepared inputs missing or invalid$/m.test(log)) return "prepared-inputs";
    if (/^FIXTURE_PROVISIONING_FAILURE Microsoft Ubuntu admission exit=\d+$/m.test(log)) return "microsoft-admission";
    return "unknown-fixture-failure";
}

export function recordExit(scenario: string, status: number | null, log: string, elapsed?: number) {
    record(scenario, "exit", status ?? -1, status === 80 ? fixtureReason(log) : undefined,
        elapsed === undefined ? undefined : { elapsed });
}

export function recordAcquisition(scenario: string, line: string) {
    if (line === "NONROOT_SNAPSHOT_CHECK") record(scenario, "snapshot-check");
    if (line === "NONROOT_COLD_INSTALL") record(scenario, "cold-install");
    if (line === "NONROOT_PACKAGES_VERIFIED") record(scenario, "packages-verified");
    if (line === "APT-MIRROR legacy-preflight=usable-ubuntu-index") record(scenario, "ubuntu-index");
    if (line.startsWith("Setting up lsof ")) record(scenario, "lsof-installed");
    const request = /^UBUNTU_SNAPSHOT_REQUEST status=(200|503) path=\/ubuntu\/pool\/[^ ]+\/lsof_[^/ ]+\.deb$/.exec(
        line,
    );
    if (request) record(scenario, request[1] === "200" ? "ubuntu-lsof-served" : "ubuntu-lsof-unavailable");
}

function assertionFamily(error: unknown) {
    if (!(error instanceof Error) || error.name !== "AssertionError") return "scenario-error";
    const { expected, operator } = error as Error & { expected?: unknown; operator?: string; };
    if (operator === "notStrictEqual") return "assertion-forbidden";
    if (typeof expected === "number") {
        if (expected >= 1000) return "assertion-timing";
        return "assertion-value";
    }
    if (typeof expected === "string") {
        if (/BROWSER|FIREFOX|CHROMIUM|playwright/.test(expected)) return "assertion-browser";
        if (/ready|READY/.test(expected)) return "assertion-readiness";
        if (/APT-MIRROR|PACKAGE|apt-|archive-unavailable/.test(expected)) return "assertion-acquisition";
    }
    return "assertion-evidence";
}

export async function checkScenario(scenario: string, check: () => Promise<void>) {
    try {
        await check();
        record(scenario, "passed");
    } catch (error) {
        record(scenario, "failed", undefined, assertionFamily(error));
        throw error;
    }
}
