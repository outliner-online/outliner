import { appendFileSync } from "node:fs";

export const journal = process.env.DIRECT_RUNNER_OS_JOURNAL;

export function record(scenario: string, phase: string, status?: number, reason?: string) {
    if (journal) appendFileSync(journal, JSON.stringify({ scenario, phase, status, reason, time: Date.now() }) + "\n");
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

export function recordExit(scenario: string, status: number | null, log: string) {
    record(scenario, "exit", status ?? -1, status === 80 ? fixtureReason(log) : undefined);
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
