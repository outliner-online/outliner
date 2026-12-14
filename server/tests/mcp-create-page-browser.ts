// Run with the server's Yjs loader. Transfer only acknowledged bytes and
// public MCP identities to the separate production browser fixture.
import { writeFileSync } from "node:fs";
import * as Y from "yjs";
import { createDocumentLoader } from "../src/persistence.js";
import { PROJECT, startMcpTestServer } from "./mcp-create-table-fixture.js";

const f = await startMcpTestServer();
try {
    const pages = [];
    for (const title of ["日本語 📝 %41", "100% ready"]) {
        const { result, payload } = await f.production.call("create_page", {
            projectId: PROJECT,
            title,
            operationId: crypto.randomUUID(),
        });
        if (result.isError || !payload.applied || payload.title !== title) throw Error("Page creation failed");
        const text = "Semantic insertion 日本語 📝";
        const { payload: item } = await f.production.call("create_item", {
            projectId: PROJECT,
            destination: { parentId: payload.pageId, position: { kind: "last" } },
            text,
            operationId: crypto.randomUUID(),
        });
        if (!item.applied) throw Error(JSON.stringify(item));
        pages.push({ title, pageId: payload.pageId, itemId: item.itemId, text });
    }
    const doc = await createDocumentLoader(f.server.persistence!)(`projects/${PROJECT}`);
    const state = Buffer.from(Y.encodeStateAsUpdate(doc!)).toString("base64");
    writeFileSync(process.argv[2], JSON.stringify({ projectId: PROJECT, pages, state }));
} finally {
    await f.stop();
}
// As in the server Mocha runner, exit after cleanup despite idle WASM handles.
process.exit(0);
