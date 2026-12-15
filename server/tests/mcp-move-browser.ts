// Bridge the OAuth server and the private UI stack with actual Yjs updates.
import { once } from "node:events";
import * as Y from "yjs";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import { PROJECT as projectId } from "./mcp-create-table-fixture.js";

const t = await pageRoomFixture();
try {
    const call = async (name: string, args: object) => {
        const { payload, result } = await t.f.production.call(name, { projectId, ...args });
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
    const vector = Y.encodeStateVector(t.original);
    process.send!({ projectId, a, b, child, state: Buffer.from(Y.encodeStateAsUpdate(t.original)).toString("base64") });
    await once(process, "message");
    const result = await call("move_item", {
        itemId: a,
        expectedParentId: pageId,
        operationId: "move",
        destination: { parentId: pageId, position: { kind: "after", itemId: b } },
    });
    if (!result.applied) throw Error("Expected reorder");
    const children = async (parentId: string) =>
        (await call("list_children", { parentId })).items.map((i: { id: string; }) => i.id);
    process.send!({
        order: await children(pageId),
        nested: await children(a),
        update: Buffer.from(Y.encodeStateAsUpdate(t.original, vector)).toString("base64"),
    });
} finally {
    await t.stop();
}
process.exit(0);
