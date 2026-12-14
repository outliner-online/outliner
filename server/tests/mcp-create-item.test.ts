import { expect } from "chai";
import * as Y from "yjs";
import { type Item, Project } from "../src/schema/app-schema.js";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import { auditRecords, deferred, PROJECT as projectId, token, UID } from "./mcp-create-table-fixture.js";
import { waitFor } from "./server-create-table-fixture.js";

describe("MCP create_item", function() {
    this.timeout(60000);
    let t: Awaited<ReturnType<typeof pageRoomFixture>>, page: Item, parent: Item, a: Item;
    const input = (kind = "after", text = "  日本語 📝  ") => ({
        projectId,
        operationId: crypto.randomUUID(),
        text,
        destination: {
            parentId: parent.id,
            position: ["after", "before"].includes(kind) ? { kind, itemId: a.id } : { kind },
        },
    });
    const call = async (args: object, requestId?: string) =>
        (await t.f.mcp.call("create_item", args, { requestId })).payload;
    const ids = () => Array.from(parent.items, i => i.id);
    beforeEach(async () => {
        t = await pageRoomFixture();
        page = Project.fromDoc(t.original).items.at(0)!;
        parent = page.items.addNode(UID);
        parent.id = "parent";
        a = parent.items.addNode(UID);
        a.id = "anchor";
    });
    afterEach(async () => t.stop());

    it("inserts exact lines by public ID and preserves siblings", async () => {
        const expected = [a.id];
        for (const kind of ["first", "last", "before", "after", "last"]) {
            const args = input(kind, expected.length === 5 ? "" : undefined);
            const { payload: p } = await t.f.production.call("create_item", args);
            expect(p).to.include({ applied: true, parentId: parent.id, pageId: page.id });
            const offset = kind === "first"
                ? 0
                : kind === "last"
                ? expected.length
                : expected.indexOf(a.id) + Number(kind === "after");
            expected.splice(offset, 0, p.itemId);
            expect(ids()).to.deep.equal(expected);
            expect(parent.items.at(offset)!.author).to.equal(UID);
            expect(p.node).to.include({ id: p.itemId, text: args.text, kind: "text", childCount: 0 });
            expect((await t.f.production.call("get_item", { projectId, itemId: p.itemId })).payload).to.deep.equal(
                p.node,
            );
        }
    });

    it("refuses malformed, inaccessible and non-Text destinations before effects", async () => {
        const { production } = t.f;
        const tool = (await production.rpc("tools/list", {})).tools.find((v: { name: string; }) =>
            v.name === "create_item"
        );
        expect(tool._meta.securitySchemes[0].scopes).to.deep.equal(["outliner.read", "outliner.write"]);
        expect(tool.outputSchema.additionalProperties).to.equal(false);
        const args = input(), position = args.destination.position;
        const create = (parentId: string, itemId = a.id) =>
            call({ ...args, destination: { parentId, position: { ...position, itemId } } });
        const layout = page.items.addNode(UID);
        layout.componentType = "layout";
        const leaf = layout.items.addNode(UID);
        leaf.componentType = "yjstable";
        const before = Y.encodeStateAsUpdate(t.original);
        expect((await production.call("create_item", args, { bearer: token(UID, "outliner.read") })).payload.code).to
            .equal("forbidden");
        for (const extra of [{ operationId: " " }, { operationId: "a".repeat(201) }, { author: "other" }, {
            destination: { parentId: parent.id, position: { kind: "last", itemId: a.id } },
        }, ...["\r", "\n", "\ud800"].map(text => ({ text }))]) {
            expect((await call({ ...args, ...extra })).code).to.equal("invalid_argument");
        }
        expect((await call({ ...args, text: "語".repeat(11000) })).code).to.equal("size_limit");
        for (const id of [layout.id, leaf.id]) expect((await create(id)).code).to.equal("kind_mismatch");
        for (const id of ["root", parent.key]) expect((await create(id)).code).to.equal("not_found");
        expect((await create(parent.id, a.key)).code).to.equal("not_found");
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(before);
        leaf.id = a.id;
        expect((await call(args)).reason).to.equal("ambiguous_item_id");
        expect(ids()).to.deep.equal([a.id]);
    });

    it("refuses unavailable storage and room replacement before publication", async () => {
        const { server, production, seams } = t.f;
        const state = Y.encodeStateAsUpdate(t.original);
        const db = server.persistence!.db;
        try {
            server.persistence!.db = undefined;
            expect((await production.call("create_item", input())).payload.code).to.equal("unavailable");
        } finally {
            server.persistence!.db = db;
        }
        seams.gate = async (_, n) => {
            if (n === 2) await t.replace();
        };
        expect((await call(input())).code).to.equal("unavailable");
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
    });

    it("continues past an unchanged checkbox and ignores ordinary children", async () => {
        page.updateText("[ ] Page");
        parent.updateText("[x] Parent");
        expect((await call(input("last", "[x] Done"))).applied).to.equal(true);
        expect(page.text).to.equal("[x] Page");
    });

    it("previews without effects, publishes one rollup and restores from SQLite alone", async () => {
        page.updateText("[x] Page");
        parent.updateText("[x] Parent");
        a.updateText("[x] A");
        parent.items.addNode(UID).updateText("plain");
        const args = input("after", "[ ] New");
        const bytes = t.bytes(), state = Y.encodeStateAsUpdate(t.original);
        const physical = parent.yMap.get("text");
        let updates = 0;
        t.original.on("update", () => updates++);
        const preview = await call({ ...args, dryRun: true });
        expect(preview).to.include({ applied: false, dryRun: true, wouldChange: true, index: 1 });
        expect(preview.rollup).to.deep.equal([parent, page].map(i => ({ itemId: i.id, checked: false })));
        expect(t.bytes()).to.deep.equal(bytes);
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        const p = await call(args);
        expect(p.applied).to.equal(true);
        expect(updates).to.equal(1);
        expect(parent.yMap.get("text")).to.equal(physical);
        const doc = new Y.Doc();
        Y.applyUpdate(doc, t.bytes());
        const restored = Project.fromDoc(doc).items.at(0)!;
        expect(restored.text).to.equal("[ ] Page");
        const branch = Array.from(restored.items).find(i => i.id === parent.id)!;
        expect(branch.text).to.equal("[ ] Parent");
        expect(branch.items.at(1)!.id).to.equal(p.itemId);
        expect(branch.items.at(1)!.text).to.equal(args.text);
    });

    it("uses peer order and current page, refusing relocated and deleted anchors", async () => {
        const args = input(), held = deferred(), resume = deferred();
        const other = Project.fromDoc(t.original).addPage("Other", UID);
        t.f.seams.gate = async (id, n) => {
            if (id === "slow" && n === 2) {
                held.resolve();
                await resume.promise;
            }
        };
        const pending = call(args, "slow");
        await held.promise;
        const peer = parent.items.addNode(UID, 0);
        parent.tree.moveChildToParent(parent.key, other.key);
        expect(ids()).to.deep.equal([peer.id, a.id]);
        expect(other.items.at(0)!.id).to.equal(parent.id);
        resume.resolve();
        const p = await pending;
        expect(p.pageId).to.equal(other.id);
        expect(p.node.pageId).to.equal(other.id);
        expect(ids()).to.deep.equal([peer.id, a.id, p.itemId]);
        t.f.seams.gate = async (id, n) => {
            if (id === "move" && n === 2) a.tree.moveChildToParent(a.key, page.key);
        };
        const retry = input();
        expect(await call(retry, "move")).to.include({ code: "stale_revision", reason: "destination_changed" });
        expect(a.parent!.parentKey).to.equal(page.key);
        a.delete();
        expect((await call(retry)).code).to.equal("not_found");
        expect(ids()).to.deep.equal([peer.id, p.itemId]);
    });

    for (const unknown of [false, true]) {
        it(`joins and replays with unknown=${unknown}`, async () => {
            const args = input(), held = deferred(), resume = deferred();
            t.f.seams.afterStore = async () => {
                held.resolve();
                await resume.promise;
                if (unknown) throw Error("lost acknowledgement");
            };
            let settled = false;
            const first = call(args).then(p => {
                settled = true;
                return p;
            });
            await held.promise;
            const retry = call(args, "retry");
            await waitFor(() => t.f.checks.has("retry"));
            expect((await call({ ...args, text: "changed" })).reason).to.equal("operation_id_reused");
            expect(settled).to.equal(false);
            resume.resolve();
            const p = await first;
            expect(p.applied).to.equal(unknown ? null : true);
            if (unknown) expect(p.code).to.equal("internal_failure");
            for (const r of [await retry, await call(args)]) {
                expect(r).to.include({ itemId: p.itemId, replayed: true, applied: p.applied });
            }
            expect(ids()).to.deep.equal([a.id, p.itemId]);
            expect(t.f.kanbanStoreCalls).to.equal(1);
            t.f.acl.revokeAll(projectId);
            expect((await call(args)).code).to.equal("forbidden");
            const rows = await auditRecords([args.operationId]);
            expect(rows.filter(r => r.entity).map(r => [r.entity, r.applied])).to.deep.equal(
                Array(3).fill([`item:${p.itemId}`, p.applied]),
            );
            expect(JSON.stringify(rows)).not.to.contain(args.text);
        });
    }
});
