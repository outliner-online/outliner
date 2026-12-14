import { expect } from "chai";
import * as Y from "yjs";
import { OutlineIndex } from "../src/mcp/outliner-read-service.js";
import { Project } from "../src/schema/app-schema.js";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import { auditRecords, PROJECT as projectId, UID } from "./mcp-create-table-fixture.js";

describe("MCP create_page acknowledged room transitions", function() {
    this.timeout(60000);
    let t: Awaited<ReturnType<typeof pageRoomFixture>>;
    beforeEach(async () => {
        t = await pageRoomFixture();
    });
    afterEach(async () => t.stop());

    for (const fromStorage of [false, true]) {
        it(`retains exact acknowledged creation and replay after replacement (loaded from storage: ${fromStorage})`, async () => {
            const { f, original, replacement } = t;
            const args = { projectId, title: "Confirmed 日本語 %41", operationId: crypto.randomUUID() };
            let acknowledged: Buffer | undefined;
            let published: Uint8Array | undefined;
            f.seams.afterStore = async room => {
                expect(room).to.equal(t.room);
                // This seam runs only AFTER the production write and exact byte readback.
                acknowledged = t.bytes();
                published = Y.encodeStateAsUpdate(original);
                await t.replace(fromStorage); // No exception or lost acknowledgement.
            };
            const first = await f.mcp.call("create_page", args);
            expect(first.result.isError).not.to.equal(true);
            const p = first.payload;
            const createdId = Project.fromDoc(original).items.at(1)!.id;
            const created = new OutlineIndex(Project.fromDoc(original));
            expect(p).to.deep.equal({
                applied: true,
                dryRun: false,
                replayed: false,
                pageId: createdId,
                title: args.title,
                page: created.serialize(created.resolve(createdId)),
            });
            expect(p.page).to.include({ id: p.pageId, pageId: p.pageId, text: args.title, childCount: 0 });
            const replay = await f.mcp.call("create_page", args);
            expect(replay.result.isError).not.to.equal(true);
            expect(replay.payload).to.deep.equal({ ...p, replayed: true });
            expect(f.kanbanStoreCalls).to.equal(1);
            expect(f.server.hocuspocus.documents.get(t.room)).to.equal(replacement);
            expect(Project.fromDoc(replacement).items.length).to.equal(fromStorage ? 3 : 2);
            expect(Boolean(Project.fromDoc(replacement).findPage(p.pageId))).to.equal(fromStorage);
            if (fromStorage) {
                const current = new OutlineIndex(Project.fromDoc(replacement));
                expect(current.serialize(current.resolve(p.pageId))).to.deep.equal(p.page);
            }
            // Neither replay nor cleanup may write/restore the stale document or alter its replacement.
            expect(t.bytes()).to.deep.equal(acknowledged);
            expect(Y.encodeStateAsUpdate(original)).to.deep.equal(published);
            const stored = new Y.Doc();
            Y.applyUpdate(stored, acknowledged!);
            expect(Project.fromDoc(stored).items.length).to.equal(2);
            expect(Project.fromDoc(stored).findPage(p.pageId)!.text).to.equal(args.title);
            stored.destroy();
            const rows = await auditRecords([args.operationId]);
            expect(rows.map(r => [r.applied, r.replayed, r.entity, r.outcome])).to.deep.equal([
                [true, false, `page:${p.pageId}`, "success"],
                [true, true, `page:${p.pageId}`, "success"],
            ]);
            expect(JSON.stringify(rows)).not.to.contain(args.title);
        });
    }

    it("withholds acknowledged identity after replacement and revocation, then replays after renewed access", async () => {
        const { f } = t;
        const args = { projectId, title: "Private acknowledged page", operationId: crypto.randomUUID() };
        f.seams.afterStore = async () => {
            await t.replace(true);
            f.acl.revokeAll(projectId);
        };
        for (let i = 0; i < 2; i++) {
            const denied = (await f.mcp.call("create_page", args)).payload;
            expect(denied.code).to.equal("forbidden");
            expect(denied).not.to.have.any.keys("pageId", "page", "title", "reason", "applied");
        }
        f.acl.grant("projectUsers", projectId, UID);
        const p = (await f.mcp.call("create_page", args)).payload;
        expect(p).to.include({ applied: true, replayed: true, title: args.title });
        expect(f.kanbanStoreCalls).to.equal(1);
        expect(Project.fromDoc(t.replacement).findPage(p.pageId)!.text).to.equal(args.title);
        const rows = await auditRecords([args.operationId]);
        expect(rows.map(r => [r.applied, r.replayed, r.entity, r.outcome])).to.deep.equal([
            [true, false, `page:${p.pageId}`, "forbidden"],
            [false, false, undefined, "forbidden"],
            [true, true, `page:${p.pageId}`, "success"],
        ]);
        expect(JSON.stringify(rows)).not.to.contain(args.title);
    });
});
