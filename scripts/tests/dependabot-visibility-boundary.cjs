// Exercise the test-only response filter through real local HTTP streams.
const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { hideSelectedArtifact, installVisibilityControl, listPath } = require(
    "./fixtures/dependabot-evidence/visibility.cjs",
);

const inventory = {
    artifacts: [{ databaseId: "41", name: "other", digest: "preserved" }, { databaseId: "42", name: "selected" }],
};

function readResponse(url, method = "POST") {
    return new Promise((resolve, reject) => {
        const request = http.request(url, { method }, response => {
            const chunks = [];
            response.on("data", chunk => chunks.push(chunk));
            response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }));
            response.on("error", reject);
        });
        request.on("error", reject);
        request.end();
    });
}

test("only the selected ID is hidden at the real exact ListArtifacts response boundary", async () => {
    const requests = [];
    let status = 200;
    const server = http.createServer((request, response) => {
        requests.push([request.method, request.url]);
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(inventory));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const trace = [];
    const restore = installVisibilityControl(http, origin, "42", row => trace.push(row));
    try {
        const hidden = await readResponse(origin + listPath);
        assert.equal(hidden.status, 200);
        assert.deepEqual(hidden.body, { artifacts: [inventory.artifacts[0]] });
        assert.equal(trace.length, 1);
        assert.equal(trace[0].selectedArtifactId, "42");
        assert.equal(trace[0].removedCount, 1);
        assert.equal(trace[0].originalCount, 2);
        assert.equal(trace[0].returnedCount, 1);
        assert.notEqual(trace[0].originalResponseSha256, trace[0].controlledResponseSha256);
        assert.deepEqual((await readResponse(origin + "/unrelated")).body, inventory);
        assert.deepEqual((await readResponse(origin + listPath, "GET")).body, inventory);
        assert.equal(trace.length, 1, "Unrelated route and method must remain unchanged");
        status = 503;
        const unavailable = await readResponse(origin + listPath);
        assert.equal(unavailable.status, 503);
        assert.deepEqual(unavailable.body, inventory);
        assert.equal(trace[1].kind, "artifact-list-inconclusive");
        assert.equal(trace.filter(row => row.kind === "artifact-list-selected-id-hidden").length, 1);
        assert.equal(requests.length, 4, "The control does not issue extra network requests");
    } finally {
        restore();
        await new Promise(resolve => server.close(resolve));
    }
});

test("absent, ambiguous, malformed and oversized inventories never create an injection witness", () => {
    for (const body of [
        {},
        { artifacts: [] },
        { artifacts: [inventory.artifacts[0]] },
        { artifacts: [inventory.artifacts[1], inventory.artifacts[1]] },
        { artifacts: [{ databaseId: "42", database_id: "42" }] },
        { artifacts: [{ databaseId: "wrong" }] },
    ]) assert.throws(() => hideSelectedArtifact(Buffer.from(JSON.stringify(body)), "42"));
    assert.throws(() => hideSelectedArtifact(Buffer.from("not JSON"), "42"));
    assert.throws(() => hideSelectedArtifact(Buffer.alloc(2 * 1024 * 1024 + 1), "42"));
    assert.throws(() => hideSelectedArtifact(Buffer.from(JSON.stringify(inventory)), "0"));
    const protoFields = Buffer.from(JSON.stringify({
        artifacts: [{ database_id: "42" }, { database_id: "43", name: "unchanged" }],
    }));
    assert.deepEqual(JSON.parse(hideSelectedArtifact(protoFields, "42").bytes), {
        artifacts: [{ database_id: "43", name: "unchanged" }],
    });
});
