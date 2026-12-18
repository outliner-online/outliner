import express from "express";
import { once } from "node:events";
import { loadConfig } from "../src/config.js";
import { LOCAL_USER_ID } from "../src/local-auth.js";
import { CreatePageTool } from "../src/mcp/create-page-tool.js";
import { createMcpRouter } from "../src/mcp/mcp-api.js";
import { OutlinerReadService } from "../src/mcp/outliner-read-service.js";
import { startOnPremServer } from "../src/onprem-server.js";
import { createDocumentStore } from "../src/persistence.js";
import { Project } from "../src/schema/app-schema.js";
import { PROJECT as projectId, rpcClient, token } from "./mcp-create-table-fixture.js";

// The browser gateway forwards both session requests and WebSockets to this backend.
// Mount MCP in the test process only, using the very same room registry and store.
const backend = await startOnPremServer(loadConfig({
    OUTLINER_DEPLOYMENT_MODE: "onprem",
    PORT: process.argv[2],
    OUTLINER_DATA_DIR: process.argv[3],
    OUTLINER_LOCAL_PASSWORD: process.env.OUTLINER_LOCAL_PASSWORD,
    LOG_LEVEL: "silent",
}));
try {
    const { directory, hocuspocus, persistence } = backend;
    const store = createDocumentStore(persistence);
    await directory.ensureDescriptor(LOCAL_USER_ID, projectId, "Private");
    await store(`projects/${projectId}`, Project.createInstance("Private").ydoc);
    const access = directory.checkAccess.bind(directory);
    const reads = new OutlinerReadService(hocuspocus, access, directory.listDescriptors.bind(directory));
    const pages = new CreatePageTool(hocuspocus, access, () => store);
    const app = express();
    app.use(express.json());
    app.use(createMcpRouter(
        reads,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        pages,
    ));
    const mcp = rpcClient(app);
    const bearer = token(LOCAL_USER_ID);
    const call = async (name: string, args: object) => {
        const { payload, result } = await mcp.call(name, { projectId, ...args }, { bearer });
        if (result.isError) throw Error(JSON.stringify(payload));
        return payload;
    };
    const { pageId } = await call("create_page", { title: "Move", operationId: "page" });
    const add = async (parentId: string, text: string) =>
        (await call("create_item", {
            destination: { parentId, position: { kind: "last" } },
            text,
            operationId: text,
        })).itemId;
    const a = await add(pageId, "Alpha"), child = await add(a, "Nested"), b = await add(pageId, "Beta");
    process.send!({ a, b, child });
    await once(process, "message");
    const room = hocuspocus.documents.get(`projects/${projectId}`);
    const browser = room?.getConnections()[0];
    if (!browser) throw Error("Expected a connected browser in the project room");
    const result = await call("move_item", {
        itemId: a,
        expectedParentId: pageId,
        operationId: "move",
        destination: { parentId: pageId, position: { kind: "after", itemId: b } },
    });
    if (!result.applied) throw Error("Expected reorder");
    if (!room?.getConnections().includes(browser)) throw Error("Browser disconnected during move");
    const children = async (parentId: string) =>
        (await call("list_children", { parentId })).items.map((i: { id: string; }) => i.id);
    process.send!({
        order: await children(pageId),
        nested: await children(a),
    });
    await once(process, "disconnect");
} finally {
    await backend.shutdown();
}
process.exit(0);
