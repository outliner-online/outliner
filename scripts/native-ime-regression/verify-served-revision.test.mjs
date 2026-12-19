import assert from "node:assert/strict";
import { test } from "node:test";
import { assertSuccessfulServedIdentityControl } from "./verify-served-revision-control.mjs";
import { committedByPath, runFixture } from "./verify-served-revision-fixture.mjs";

test("served revision: two recoverable resets use bounded causal evidence", async () => {
    const control = await runFixture("reset-twice");
    assert.deepEqual(control.result.attempts.slice(0, 2).map(a => a.error?.code), ["ECONNRESET", "ECONNRESET"]);
    const options = { ...control, committedByPath, requiredInjectedFaults: 2, maxAttempts: 3 };
    assertSuccessfulServedIdentityControl(options);
    const missingFile = structuredClone(control.result);
    missingFile.files.pop();
    assert.throws(() => assertSuccessfulServedIdentityControl({ ...options, result: missingFile }));

    const acceptedWrongBytes = structuredClone(control.result);
    acceptedWrongBytes.files[0].servedSha256 = `${
        acceptedWrongBytes.files[0].committedSha256 === "0".repeat(64) ? "1" : "0"
    }${acceptedWrongBytes.files[0].committedSha256.slice(1)}`;
    assert.throws(() => assertSuccessfulServedIdentityControl({ ...options, result: acceptedWrongBytes }));

    const observations = control.transportObservations;
    assert.throws(() =>
        assertSuccessfulServedIdentityControl({ ...options, transportObservations: observations.slice(0, -1) })
    );
    const swapped = [observations[1], observations[0], ...observations.slice(2)];
    assert.throws(() => assertSuccessfulServedIdentityControl({ ...options, transportObservations: swapped }));
    assert.throws(() => assertSuccessfulServedIdentityControl({ ...options, requiredInjectedFaults: 3 }));
    assert.throws(() => assertSuccessfulServedIdentityControl({ ...options, maxAttempts: 2 }));
});

test("served revision: disabling retry recovery is detected", async () => {
    await assertResetLimit("reset-twice", 1);
});

test("served revision: persistent resets exhaust exactly three attempts", async () => {
    await assertResetLimit("reset-always", 3);
});

async function assertResetLimit(mode, limit) {
    const { result, transportObservations } = await runFixture(mode, mode === "reset-always" ? undefined : limit);
    assert.equal(result.verified, false);
    assert.equal(result.failure.kind, "unavailable");
    assert.equal(result.failure.code, "ECONNRESET");
    assert.equal(result.files.length, 0);
    const path = Object.keys(committedByPath)[0];
    const attempts = Array.from({ length: limit }, (_, i) => i + 1);
    assert.deepEqual(transportObservations, attempts.map(attempt => ({ path, attempt, outcome: "reset" })));
    assert.deepEqual(result.attempts.map(a => [a.path, a.attempt, a.error?.code]),
        attempts.map(attempt => [path, attempt, "ECONNRESET"]));
}

for (const mode of ["matching", "reset", "hang", "hang-body", "wrong", "wrong-layout-helper", "dirty"]) {
    test(`served revision: ${mode}`, async () => {
        const { result } = await runFixture(mode);
        assert.equal(result.verified, mode === "matching");
        if (mode === "matching") return;
        if (["reset", "hang", "hang-body"].includes(mode)) {
            assert.equal(result.failure.kind, "unavailable");
            assert.equal(result.attempts.length, 3);
            assert.ok(result.attempts.every(attempt => attempt.error && attempt.url && attempt.phase));
            assert.ok(result.elapsedMs < 7000);
        } else assert.equal(result.failure.kind, "mismatch");
    });
}

test("served revision: diagnostics preserve gaps between same-path attempts", () => {
    const path = Object.keys(committedByPath)[0];
    const secret = "private-fixture-value";
    const attempts = ["ECONNREFUSED", "UND_ERR_SOCKET", "UND_ERR_SOCKET"].map((code, index) => ({
        path,
        attempt: index + 1,
        phase: "request",
        error: { code, message: secret },
        url: secret,
    }));
    const result = {
        verified: false,
        failure: { kind: "unavailable", code: "UND_ERR_SOCKET", message: secret },
        attempts,
    };
    const transportObservations = [2, 3].map(attempt => ({ path, attempt, outcome: "reset" }));
    assert.throws(() => assertSuccessfulServedIdentityControl({
        result,
        transportObservations,
        committedByPath,
        requiredInjectedFaults: 2,
        maxAttempts: 3,
    }), error => {
        assert.ok(!error.message.includes(secret));
        const report = JSON.parse(error.message);
        assert.equal(report.kind, "unavailable");
        assert.deepEqual(report.attempts.map(a => [a.attempt, a.code, a.fixture]), [
            [1, "ECONNREFUSED", "unmatched"],
            [2, "UND_ERR_SOCKET", "reset"],
            [3, "UND_ERR_SOCKET", "reset"],
        ]);
        assert.equal(report.requests.length, 2);
        return true;
    });
});

test("served revision: diagnostics bound and sanitize unexpected observations", () => {
    const entry = { path: "private", attempt: 1, outcome: "private", phase: "private", error: { code: "private" } };
    const entries = Array(100).fill(entry);
    assert.throws(() => assertSuccessfulServedIdentityControl({
        result: { verified: false, attempts: entries, failure: { kind: "private", code: "private" } },
        transportObservations: entries,
        committedByPath,
        requiredInjectedFaults: 2,
        maxAttempts: 3,
    }), error => {
        assert.ok(!error.message.includes("private"));
        const report = JSON.parse(error.message);
        assert.equal(report.attemptCount, 100);
        assert.equal(report.requestCount, 100);
        assert.equal(report.attempts.length, 24);
        assert.equal(report.requests.length, 24);
        return true;
    });
});

test("served revision: a missing required response fails closed", async () => {
    const { result, transportObservations } = await runFixture("missing");
    assert.equal(result.verified, false);
    assert.equal(result.failure.kind, "mismatch");
    const path = Object.keys(committedByPath).at(-1);
    assert.deepEqual(transportObservations.at(-1), { path, attempt: 1, outcome: "missing" });
    const file = result.files.at(-1);
    assert.equal(file.path, path);
    assert.equal(file.status, 404);
    assert.equal(file.servedSha256, null);
    assert.equal(file.matches, false);
});

test("served revision: disconnect before HTTP consumes an attempt without an observed request", async () => {
    const control = await runFixture("before-http");
    assert.equal(control.result.verified, false);
    assert.equal(control.result.failure.kind, "unavailable");
    assert.throws(() => assertSuccessfulServedIdentityControl({
        ...control,
        committedByPath,
        requiredInjectedFaults: 2,
        maxAttempts: 3,
    }), error => {
        const report = JSON.parse(error.message);
        assert.deepEqual(report.attempts.map(a => a.fixture), ["unmatched", "reset", "reset"]);
        assert.deepEqual(report.requests.map(r => r.attempt), [2, 3]);
        return true;
    });
});
