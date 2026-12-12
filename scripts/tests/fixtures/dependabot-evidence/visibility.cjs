// Test-only control of the official artifact service's real ListArtifacts response.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { Readable } = require("node:stream");

const listPath = "/twirp/github.actions.results.api.v1.ArtifactService/ListArtifacts";
const maxBytes = 2 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function hideSelectedArtifact(bytes, selectedId) {
    assert.match(selectedId, /^[1-9]\d*$/, "Visibility control requires one selected artifact ID");
    assert.ok(bytes.length <= maxBytes, "ListArtifacts response exceeds the fixture byte bound");
    let body;
    try {
        body = JSON.parse(bytes.toString("utf8"));
    } catch {
        throw new Error("Visibility control requires valid ListArtifacts JSON");
    }
    assert.ok(body && !Array.isArray(body) && Array.isArray(body.artifacts), "Missing real artifact inventory");
    const ids = body.artifacts.map(artifact => {
        assert.ok(artifact && typeof artifact === "object", "Invalid artifact inventory entry");
        // Protobuf JSON accepts the declared field name and its lowerCamelCase form.
        const forms = [artifact.databaseId, artifact.database_id].filter(value => value !== undefined);
        assert.equal(forms.length, 1, "Missing or ambiguous database ID in artifact inventory");
        const id = String(forms[0]);
        assert.match(id, /^[1-9]\d*$/, "Invalid database ID in artifact inventory");
        return id;
    });
    assert.equal(ids.filter(id => id === selectedId).length, 1,
        "Visibility control is inconclusive: selected artifact was not returned exactly once");
    const filtered = { ...body, artifacts: body.artifacts.filter((_, index) => ids[index] !== selectedId) };
    const output = Buffer.from(JSON.stringify(filtered));
    return {
        bytes: output,
        observation: {
            selectedArtifactId: selectedId,
            originalCount: body.artifacts.length,
            returnedCount: filtered.artifacts.length,
            removedCount: 1,
            originalResponseSha256: digest(bytes),
            controlledResponseSha256: digest(output),
        },
    };
}

function installVisibilityControl(transport, expectedOrigin, selectedId, record) {
    const expected = new URL(expectedOrigin);
    const request = transport.request;
    transport.request = function(...args) {
        const first = args[0];
        const url = first instanceof URL || typeof first === "string" ? new URL(first) : undefined;
        const options = url ? (typeof args[1] === "object" ? args[1] : {}) : first;
        const target = url ?? new URL(`${options.protocol ?? expected.protocol}//${options.hostname ?? options.host}`);
        if (!url && options.port) target.port = String(options.port);
        const origin = target.origin;
        const pathname = url?.pathname ?? options.path;
        if (origin !== expected.origin || pathname !== listPath || options.method !== "POST") {
            return request.apply(this, args);
        }
        const callback = args.at(-1);
        assert.equal(typeof callback, "function", "Official ListArtifacts callback is required");
        args[args.length - 1] = function(response) {
            const receiver = this;
            if (response.statusCode !== 200) {
                record({ kind: "artifact-list-inconclusive", statusCode: response.statusCode });
                return callback.call(receiver, response);
            }
            assert.ok(!response.headers["content-encoding"] || response.headers["content-encoding"] === "identity",
                "Visibility control requires an uncompressed real ListArtifacts response");
            const chunks = [];
            let size = 0;
            response.on("data", chunk => {
                size += chunk.length;
                assert.ok(size <= maxBytes, "ListArtifacts response exceeds the fixture byte bound");
                chunks.push(Buffer.from(chunk));
            });
            response.on("error", error => result.destroy(error));
            response.on("end", () => {
                const hidden = hideSelectedArtifact(Buffer.concat(chunks), selectedId);
                record({
                    kind: "artifact-list-selected-id-hidden",
                    path: listPath,
                    statusCode: 200,
                    ...hidden.observation,
                });
                const message = Readable.from([hidden.bytes]);
                Object.assign(message, {
                    statusCode: response.statusCode,
                    statusMessage: response.statusMessage,
                    headers: { ...response.headers, "content-length": String(hidden.bytes.length) },
                });
                callback.call(receiver, message);
            });
        };
        const result = request.apply(this, args);
        return result;
    };
    return () => {
        transport.request = request;
    };
}

module.exports = { hideSelectedArtifact, installVisibilityControl, listPath };
