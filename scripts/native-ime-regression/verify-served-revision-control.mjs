import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const transientCodes = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "TimeoutError",
]);
const sha256 = value => createHash("sha256").update(value).digest("hex");

// This is the test oracle for the real-transport fixture. It deliberately uses
// fixture-owned bytes and transport observations rather than trusting verified.
export function assertSuccessfulServedIdentityControl(control) {
    try {
        checkControl(control);
    } catch (error) {
        // Never print assertion operands, URLs, exception text or response data.
        throw new Error(JSON.stringify(diagnostic(control, error.operator)));
    }
}

function diagnostic({ result, transportObservations, committedByPath }, operator) {
    const limit = 24; // Eight required files, three attempts each.
    const known = (value, choices) => choices.includes(value) ? value : "other";
    const number = value => Number.isSafeInteger(value) ? value : undefined;
    const code = value =>
        value === undefined
            ? undefined
            : known(value, [...transientCodes, "OVERALL_TIMEOUT", "EPIPE", "ETIMEDOUT", "EPERM"]);
    const identity = entry => ({
        path: known(entry.path, Object.keys(committedByPath)),
        attempt: number(entry.attempt),
    });
    const requests = transportObservations.slice(0, limit).map(request => ({
        ...identity(request),
        outcome: known(request.outcome, ["served", "reset", "missing", "hang", "hang-body"]),
    }));
    return {
        kind: result.verified === true ? "oracle" : known(result.failure?.kind, ["unavailable", "mismatch"]),
        code: code(result.failure?.code),
        assertion: operator,
        attemptCount: result.attempts.length,
        requestCount: transportObservations.length,
        attempts: result.attempts.slice(0, limit).map(entry => {
            const matches = requests.filter(request =>
                request.path === entry.path && request.attempt === entry.attempt
            );
            return {
                ...identity(entry),
                phase: known(entry.phase, ["request", "body", "received"]),
                status: number(entry.status),
                code: code(entry.error?.code),
                elapsedMs: number(entry.elapsedMs),
                fixture: matches.length > 1 ? "ambiguous" : matches[0]?.outcome ?? "unmatched",
            };
        }),
        requests,
    };
}

function checkControl({
    result,
    committedByPath,
    transportObservations,
    requiredInjectedFaults,
    maxAttempts,
}) {
    assert.equal(result.verified, true, "the verifier must report success");
    assert.equal(result.trackedModifications, "", "the tracked checkout must be clean");

    const requiredPaths = Object.keys(committedByPath);
    assert.deepEqual(result.files.map(file => file.path), requiredPaths, "every required file must be verified once");
    for (const [index, path] of requiredPaths.entries()) {
        const file = result.files[index];
        const expectedHash = sha256(committedByPath[path]);
        assert.equal(file.status, 200, `${path} must be served successfully`);
        assert.equal(file.committedSha256, expectedHash, `${path} must use the independently known commit bytes`);
        assert.equal(file.servedSha256, expectedHash, `${path} must serve the independently known commit bytes`);
        assert.equal(file.matches, true, `${path} must match`);
    }

    assert.equal(
        transportObservations.filter(observation => observation.outcome === "reset").length,
        requiredInjectedFaults,
        "every intended socket reset must be delivered",
    );
    assert.equal(result.attempts.length, transportObservations.length, "every transport request must be accounted for");

    const attemptsByPath = new Map(requiredPaths.map(path => [path, []]));
    result.attempts.forEach((attempt, index) => {
        const transport = transportObservations[index];
        assert.equal(attempt.path, requiredPaths[Math.max(0, index - requiredInjectedFaults)]);
        assert.equal(attempt.attempt, transport.attempt, "fixture must observe the exact retry");
        assert.equal(transport.outcome, index < requiredInjectedFaults ? "reset" : "served");
        assert.equal(attempt.path, transport.path, `attempt ${index + 1} must correspond to its transport request`);
        assert.ok(attemptsByPath.has(attempt.path), `attempt ${index + 1} must target a required file`);
        attemptsByPath.get(attempt.path).push(attempt);
        if (transport.outcome === "reset") {
            assert.ok(attempt.error, `reset attempt ${index + 1} must record an error`);
            assert.ok(
                transientCodes.has(attempt.error.code),
                `reset attempt ${index + 1} must use the transient policy`,
            );
        } else {
            assert.equal(attempt.phase, "received", `served attempt ${index + 1} must receive its body`);
            assert.equal(attempt.status, 200, `served attempt ${index + 1} must record HTTP 200`);
            assert.equal(attempt.error, undefined, `served attempt ${index + 1} must not record an error`);
        }
    });

    for (const [path, attempts] of attemptsByPath) {
        assert.ok(attempts.length > 0 && attempts.length <= maxAttempts, `${path} must stay within its attempt budget`);
        assert.deepEqual(attempts.map(attempt => attempt.attempt), attempts.map((_, index) => index + 1));
        assert.equal(attempts.at(-1).phase, "received", `${path} must finish with a received response`);
    }
}
