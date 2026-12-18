import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { assertSuccessfulServedIdentityControl } from "./verify-served-revision-control.mjs";
import { committedByPath, runFixture } from "./verify-served-revision-fixture.mjs";
import { waitForServices } from "./windows/localhost-readiness.mjs";

test("served revision: two recoverable resets use bounded causal evidence", async () => {
    const control = await runFixture("reset-twice");
    assertSuccessfulServedIdentityControl({
        ...control,
        committedByPath,
        requiredInjectedFaults: 2,
        maxAttempts: 3,
    });
    const missingFile = structuredClone(control.result);
    missingFile.files.pop();
    assert.throws(() =>
        assertSuccessfulServedIdentityControl({
            result: missingFile,
            transportObservations: control.transportObservations,
            committedByPath,
            requiredInjectedFaults: 2,
            maxAttempts: 3,
        })
    );

    const acceptedWrongBytes = structuredClone(control.result);
    acceptedWrongBytes.files[0].servedSha256 = `${
        acceptedWrongBytes.files[0].committedSha256 === "0".repeat(64) ? "1" : "0"
    }${acceptedWrongBytes.files[0].committedSha256.slice(1)}`;
    assert.throws(() =>
        assertSuccessfulServedIdentityControl({
            result: acceptedWrongBytes,
            transportObservations: control.transportObservations,
            committedByPath,
            requiredInjectedFaults: 2,
            maxAttempts: 3,
        })
    );

    const unaccountedTransport = control.transportObservations.slice(0, -1);
    assert.throws(() =>
        assertSuccessfulServedIdentityControl({
            result: control.result,
            transportObservations: unaccountedTransport,
            committedByPath,
            requiredInjectedFaults: 2,
            maxAttempts: 3,
        })
    );

    assert.throws(() =>
        assertSuccessfulServedIdentityControl({
            ...control,
            committedByPath,
            requiredInjectedFaults: 3,
            maxAttempts: 3,
        })
    );

    assert.throws(() =>
        assertSuccessfulServedIdentityControl({
            ...control,
            committedByPath,
            requiredInjectedFaults: 2,
            maxAttempts: 2,
        })
    );
});

test("served revision: disabling retry recovery is detected", async () => {
    const { result } = await runFixture("reset-twice", 1);
    assert.equal(result.verified, false);
    assert.equal(result.failure.kind, "unavailable");
    assert.equal(result.attempts.length, 1);
});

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

test("Windows localhost readiness retries transient errors and requires every response in the same round", async t => {
    let requests = 0;
    const server = createServer((request, response) => {
        if (request.url === "/hang") return;
        if (request.url === "/redirect") response.writeHead(302, { Location: "/" });
        if (request.url === "/starting" && ++requests === 1) return request.socket.destroy();
        response.end("ready");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const recovered = await waitForServices([base, base + "/starting"], 5000);
    assert.equal(recovered.ready, true);
    assert.ok(requests >= 2);

    const failed = await waitForServices([base, base + "/redirect", base + "/hang"], 1000);
    assert.equal(failed.ready, false);
    assert.deepEqual(failed.services, { [base]: true, [base + "/redirect"]: false, [base + "/hang"]: false });
    assert.equal(failed.observations[base + "/redirect"].status, 302);
    assert.equal(failed.observations[base + "/hang"].error, "TimeoutError");
});
