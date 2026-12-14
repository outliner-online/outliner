import { expect } from "chai";
import { Project } from "../src/schema/app-schema.js";
import {
    type McpTestServer,
    PROJECT as projectId,
    startMcpTestServer,
    token,
    UID,
} from "./mcp-create-table-fixture.js";
import { rpc } from "./mcp-events-fixture.js";
import { withRoom } from "./server-create-table-fixture.js";

describe("live outline discovery over MCP", function() {
    this.timeout(120_000);
    let f: McpTestServer;
    const room = `projects/${projectId}`;
    beforeEach(async () => {
        f = await startMcpTestServer();
    });
    afterEach(async () => f.stop());
    const read = async (name: string, args = {}) => {
        const { result } = await rpc(f.server.server, "tools/call", { name, arguments: { projectId, ...args } },
            token(UID, "outliner.read"));
        return JSON.parse(result.content[0].text);
    };

    it("advertises strict listings and rejects malformed inputs", async () => {
        const { result } = await rpc(f.server.server, "tools/list", {}, token(UID, "outliner.read"));
        for (const name of ["list_pages", "list_children"]) {
            const tool = result.tools.find((t: { name: string; }) => t.name === name);
            expect(tool.inputSchema.additionalProperties).to.equal(false);
            expect(tool.outputSchema.additionalProperties).to.equal(false);
            expect(tool.annotations.readOnlyHint).to.equal(true);
            expect(tool._meta.securitySchemes[0].scopes).to.deep.equal(["outliner.read"]);
        }
        for (const args of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { limit: "1" }, { extra: true }, {
            cursor: "bad",
        }]) {
            expect(await read("list_pages", args)).to.include({ code: "invalid_argument" });
        }
        expect(await read("list_children")).to.include({ code: "invalid_argument" });
    });

    it("resolves only public IDs and checks relationships beyond the window", async () => {
        const { key, parentId } = await withRoom(f.server.hocuspocus, room, doc => {
            const page = Project.fromDoc(doc).items.at(0)!;
            const line = page.items.at(0)!;
            line.id = "public";
            page.items.addNode(UID).id = "later";
            return { key: line.key, parentId: page.id };
        });
        const args = { parentId, limit: 1 };
        const first = await read("list_children", args);
        expect(first.items[0]).to.include({
            id: "public",
            parentId,
            pageId: parentId,
            isPage: false,
            text: "existing item",
        });
        expect(await read("get_item", { itemId: key })).to.include({ code: "not_found" });
        expect(await read("get_item", { itemId: "public" })).to.deep.equal(first.items[0]);
        const [page, child] = await read("get_ancestors", { itemId: "public" });
        expect(child).to.deep.equal(first.items[0]);
        expect(page).to.deep.equal((await read("list_pages")).items[0]);
        expect(page).to.include({ isPage: true, pageId: parentId, id: parentId, childCount: 2 });
        expect(page).not.to.have.property("parentId");
        expect(await read("list_children", { parentId: "public" })).to.deep.equal({
            items: [],
            returnedCount: 0,
            totalCount: 0,
            hasMore: false,
        });
        expect(await read("list_children", { parentId: key })).to.include({ code: "not_found" });
        const cursor = first.nextCursor;
        expect(await read("list_pages", { cursor })).to.include({ code: "invalid_argument" });
        expect(await read("list_children", { parentId: "public", cursor })).to.include({ code: "invalid_argument" });
        const setLater = (id: string) => withRoom(f.server.hocuspocus, room, doc => {
            Project.fromDoc(doc).items.at(0)!.items.at(1)!.id = id;
        });
        await setLater("public");
        const ambiguous = { code: "validation_failed", reason: "ambiguous_item_id" };
        expect(await read("list_children", args)).to.include(ambiguous);
        expect(await read("get_item", { itemId: "public" })).to.include(ambiguous);
        expect(await read("list_children", { ...args, cursor })).to.include({
            code: "stale_revision",
            reason: "stale_cursor",
        });
        await setLater(parentId);
        expect(await read("get_item", { itemId: "public" })).to.include(ambiguous);
        expect(await read("list_children", { ...args, cursor })).to.include(ambiguous);
        await setLater("bad/id");
        expect(await read("list_children", { parentId })).to.include({
            code: "validation_failed",
            reason: "invalid_item_id",
        });
    });

    it("continues past subtree and search caps and survives an unrelated edit", async () => {
        const { ids, parentId } = await withRoom(f.server.hocuspocus, room, doc => {
            const page = Project.fromDoc(doc).addPage("Long", UID);
            const ids = Array.from({ length: 503 }, (_, i) => {
                const line = page.items.addNode(UID);
                line.updateText(`line ${i}`);
                return line.id;
            });
            return { ids, parentId: page.id };
        });
        const pages = await read("list_pages", { limit: 1 });
        expect(pages.items[0].text).to.equal("Plans");
        const last = await read("list_pages", { cursor: pages.nextCursor });
        expect(last.items[0].id).to.equal(parentId);
        expect(last).to.include({ returnedCount: 1, totalCount: 2, hasMore: false });
        expect(last).not.to.have.property("nextCursor");
        const tree = await read("get_subtree", { itemId: parentId, limit: 500 });
        expect(tree.truncated).to.equal(true);
        expect(tree.root.children).to.have.length(499);
        expect(await read("search_items", { query: "line", limit: 1 })).to.include({
            returnedCount: 1,
            totalCount: 503,
            hasMore: true,
        });
        const args = { parentId: tree.root.children[0].parentId };
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
            const result = await read("list_children", { ...args, cursor });
            expect(result).to.include({ totalCount: 503, returnedCount: Math.min(100, 503 - seen.length) });
            seen.push(...result.items.map((item: { id: string; }) => item.id));
            cursor = result.nextCursor;
            expect(result.hasMore).to.equal(!!cursor);
        } while (cursor);
        expect(seen).to.deep.equal(ids);
        const first = await read("list_children", { ...args, limit: 1 });
        expect(first.nextCursor).to.be.a("string").and.not.be.empty;
        await withRoom(f.server.hocuspocus, room, doc => Project.fromDoc(doc).items.at(0)!.updateText("Edited"));
        const resumed = await read("list_children", { ...args, cursor: first.nextCursor, limit: 1 });
        expect(resumed.items[0].id).to.equal(ids[1]);
    });

    for (const change of ["parent deletion", "anchor deletion", "anchor reparenting"] as const) {
        it(`reports a stale child cursor after ${change}`, async () => {
            const { parentId, anchorId, nextId } = await withRoom(f.server.hocuspocus, room, doc => {
                const parent = Project.fromDoc(doc).addPage("Cursor parent", UID);
                return {
                    parentId: parent.id,
                    anchorId: parent.items.addNode(UID).id,
                    nextId: parent.items.addNode(UID).id,
                };
            });
            const args = { parentId, limit: 1 };
            const first = await read("list_children", args);
            expect(first.items.map((item: { id: string; }) => item.id)).to.deep.equal([anchorId]);
            expect(first).to.include({ returnedCount: 1, totalCount: 2, hasMore: true });
            const cursor = first.nextCursor;
            expect(cursor).to.be.a("string").and.not.be.empty;
            expect((await read("list_children", { ...args, cursor })).items[0].id).to.equal(nextId);

            await withRoom(f.server.hocuspocus, room, doc => {
                const project = Project.fromDoc(doc);
                const parent = project.items.at(1)!;
                const anchor = parent.items.at(0)!;
                if (change === "parent deletion") parent.delete();
                else if (change === "anchor deletion") anchor.delete();
                else project.tree.moveChildToParent(anchor.key, project.items.at(0)!.key);
            });
            const result = await read("list_children", { ...args, cursor });
            expect(result).to.include({ code: "stale_revision", reason: "stale_cursor" });
            expect(result).not.to.have.any.keys("items", "totalCount", "returnedCount", "nextCursor");
        });
    }

    it("rejects malformed and wrong-target cursors for a missing parent", async () => {
        const parentId = await withRoom(f.server.hocuspocus, room, doc => {
            return Project.fromDoc(doc).addPage("Deleted parent", UID).id;
        });
        const { nextCursor } = await read("list_pages", { limit: 1 });
        expect(nextCursor).to.be.a("string").and.not.be.empty;
        await withRoom(f.server.hocuspocus, room, doc => Project.fromDoc(doc).items.at(1)!.delete());
        const cursorless = await read("list_children", { parentId });
        const malformed = await read("list_children", { parentId, cursor: "bad" });
        const wrongTarget = await read("list_children", { parentId, cursor: nextCursor });
        expect([cursorless.code, malformed.code, wrongTarget.code]).to.deep.equal([
            "not_found",
            "invalid_argument",
            "invalid_argument",
        ]);
    });

    it("fails closed during acquisition and release, leaving absent projects uninitialized", async () => {
        const host = f.server.hocuspocus;
        f.acl.grant("projectUsers", "absent", UID);
        expect(await read("list_pages", { projectId: "absent" })).to.include({ code: "not_found" });
        await withRoom(host, "projects/absent", doc => expect(doc.getMap("orderedTree").size).to.equal(0));
        await withRoom(host, "projects/absent", doc => doc.getMap("orderedTree").set("orphan", true));
        expect(await read("list_pages", { projectId: "absent" })).to.include({ code: "unavailable" });
        f.seams.gate = async (_, check) => {
            if (check === 2) {
                host.documents.delete(room);
                await withRoom(host, room, doc => Project.fromDoc(doc).items.at(0)!.updateText("Replacement"));
            }
        };
        const replaced = await f.mcp.call("list_pages", { projectId });
        expect(replaced.payload).to.include({ code: "unavailable" });
        expect((await read("list_pages")).items[0].text).to.equal("Replacement");
        f.seams.gate = (_, check) => {
            if (check === 2) f.acl.revokeAll(projectId);
        };
        expect((await f.mcp.call("list_children", { projectId, parentId: "missing" })).payload).to.include({
            code: "forbidden",
        });
        f.acl.grant("projectUsers", projectId, UID);
        f.seams.gate = undefined;
        f.seams.beforeReadRoomDisconnect = async () => f.acl.revokeAll(projectId);
        const denied = await f.mcp.call("list_pages", { projectId });
        expect(denied.payload).to.include({ code: "forbidden" });
        expect(denied.result).not.to.have.property("structuredContent");
        expect(denied.payload).not.to.have.any.keys("items", "totalCount", "returnedCount");
    });
});
