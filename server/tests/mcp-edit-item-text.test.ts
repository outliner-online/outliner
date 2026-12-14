import { expect } from "chai";
import * as Y from "yjs";
import { type Item, Project } from "../src/schema/app-schema.js";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import { auditRecords, PROJECT as projectId, token, UID } from "./mcp-create-table-fixture.js";

describe("edit_item_text HTTP", function() {
    this.timeout(60000);
    const name = "edit_item_text", itemId = "public";
    let t: Awaited<ReturnType<typeof pageRoomFixture>>, page: Item, parent: Item, item: Item;
    const args = (...pairs: string[][]) => ({
        projectId,
        itemId,
        operationId: crypto.randomUUID(),
        edits: pairs.map(([oldText, newText]) => ({ oldText, newText })),
    });
    const call = async (input: object, bearer?: string) => (await t.f.production.call(name, input, { bearer })).payload;
    const body = (doc: Y.Doc) => Project.fromDoc(doc).items.at(0)!.items.at(0)!.items.at(0)!;
    const physical = (i: Item) => i.yMap.get("text") as Y.Text;
    const anchor = (i: Item, n: number) => Y.createRelativePositionFromTypeIndex(physical(i), n).item;
    beforeEach(async () => {
        t = await pageRoomFixture();
        page = Project.fromDoc(t.original).items.at(0)!;
        parent = page.items.addNode(UID, 0);
        item = parent.items.addNode(UID);
        item.id = itemId;
    });
    afterEach(async () => t.stop());

    it("converges after disconnected edits without recreating the middle", async () => {
        item.updateText("ABCDEFGHIJ");
        item.addTag("keep");
        const child = item.items.addNode(UID), map = item.yMap, text = physical(item);
        const peer = new Y.Doc();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(t.original));
        const other = body(peer), peerMap = other.yMap, peerText = physical(other);
        const anchors = [3, 4, 5, 6].map(n => anchor(item, n));
        peerText.insert(5, "!");
        const p = await call(args(["C", "X"], ["H", "Y"]));
        expect(p).to.include({ applied: true, projectId, itemId, text: "ABXDEFGYIJ" });
        expect((await t.f.production.call("get_item", { projectId, itemId })).payload).to.include({
            text: p.text,
            revision: p.revision,
        });
        expect(item.text).to.equal("ABXDEFGYIJ");
        expect(other.text).to.equal("ABCDE!FGHIJ");
        const local = Y.encodeStateAsUpdate(t.original), remote = Y.encodeStateAsUpdate(peer);
        Y.applyUpdate(peer, local);
        Y.applyUpdate(t.original, remote);
        for (const doc of [peer, t.original]) {
            const current = body(doc);
            expect(current.text).to.equal("ABXDE!FGYIJ");
            expect(current.yMap).to.equal(doc === peer ? peerMap : map);
            expect(physical(current)).to.equal(doc === peer ? peerText : text);
            expect([3, 4, 6, 7].map(n => anchor(current, n))).to.deep.equal(anchors);
            expect(current.items.at(0)!.id).to.equal(child.id);
            expect(current.tags).to.deep.equal(["keep"]);
        }
        peer.destroy();
    });

    it("stores one transaction through the checkbox page without a browser or shutdown", async () => {
        page.updateText("[ ] Page");
        parent.updateText("[x] Parent");
        parent.items.addNode(UID).updateText("ordinary");
        item.updateText("[ ] Task");
        const suffix = anchor(page, 4), input = args(["[ ]", "[x]"]);
        const bytes = t.bytes(), state = Y.encodeStateAsUpdate(t.original);
        let updates = 0;
        t.original.on("update", () => updates++);
        expect(await call({ ...input, dryRun: true })).to.include({
            applied: false,
            dryRun: true,
            wouldChange: true,
            text: "[x] Task",
        });
        expect(t.bytes()).to.deep.equal(bytes);
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        expect((await call(input)).applied).to.equal(true);
        expect(updates).to.equal(1);
        expect(anchor(page, 4)).to.deep.equal(suffix);
        const stored = new Y.Doc();
        Y.applyUpdate(stored, t.bytes());
        expect(body(stored).text).to.equal("[x] Task");
        expect(Project.fromDoc(stored).items.at(0)!.text).to.equal("[x] Page");
        stored.destroy();
        expect((await call(args(["x", " "]))).applied).to.equal(true);
        expect([parent.text, page.text]).to.deep.equal(["[ ] Parent", "[ ] Page"]);
    });

    it("validates exact original intervals and retains Unicode edges", async () => {
        expect((await call(args(["", "one"], ["", "two"]))).reason).to.equal("empty_selector");
        expect((await call(args(["", "foo bar"]))).text).to.equal("foo bar");
        expect((await call(args(["foo", "bar"], ["bar", "baz"]))).text).to.equal("bar baz");
        item.updateText("ac");
        expect((await call(args(["a", "ab"], ["c", "d"]))).text).to.equal("abd");
        item.updateText("日本😀e\u0301\r\n");
        const edges = [0, 4].map(n => anchor(item, n));
        expect((await call(args(["é", "E"]))).reason).to.equal("text_not_found");
        expect((await call(args(["\r", ""]))).reason).to.equal("multiline_text");
        expect((await call(args(["日本😀e", "日本😁e"], ["\r\n", ""]))).text).to.equal("日本😁e\u0301");
        expect([0, 4].map(n => anchor(item, n))).to.deep.equal(edges);
    });

    it("advertises and audits strict refusals without effects", async () => {
        const tool = (await t.f.production.rpc("tools/list", {})).tools.find((v: { name: string; }) => v.name === name);
        expect(tool._meta.securitySchemes[0].scopes).to.deep.equal(["outliner.read", "outliner.write"]);
        expect(tool.annotations.readOnlyHint).to.equal(false);
        expect(tool.outputSchema.properties).to.have.property("revision");
        expect(tool.inputSchema.additionalProperties).to.equal(false);
        item.updateText("aaabc");
        const visual = parent.items.addNode(UID);
        visual.componentType = "layout";
        const input = args(["b", "secret"]), edit = input.edits[0];
        const state = Y.encodeStateAsUpdate(t.original);
        const bad = [{ extra: true }, { operationId: " " }, { operationId: "a".repeat(201) }, { edits: [] }, {
            edits: Array(101).fill(edit),
        }, { edits: [{ ...edit, extra: true }] }, { edits: [{ ...edit, newText: 0 }] }, args(["\ud800", ""]),
            args(["b", "\udfff"])];
        for (const extra of bad) expect((await call({ ...input, ...extra })).code).to.equal("invalid_argument");
        expect((await call(args(["b", "語".repeat(11000)]))).code).to.equal("size_limit");
        expect((await call(input, token(UID, "outliner.read"))).code).to.equal("forbidden");
        for (const id of [page.id, visual.id]) {
            expect((await call({ ...input, itemId: id })).code).to.equal("kind_mismatch");
        }
        expect((await call({ ...input, itemId: item.key })).code).to.equal("not_found");
        for (
            const [reason, ...selectors] of [["empty_selector", ""], ["ambiguous_text", "aa"], ["overlapping_edits",
                "ab", "bc"], ["overlapping_edits", "b", "b"], ["text_not_found", "b", "secret"]]
        ) {
            expect(await call(args(...selectors.map(s => [s, "secret"])))).to.include({
                code: "validation_failed",
                reason,
            });
        }
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        visual.id = itemId;
        expect((await call(input)).reason).to.equal("ambiguous_item_id");
        visual.delete();
        item.delete();
        expect((await call(input)).code).to.equal("not_found");
        const rows = await auditRecords([input.operationId]);
        expect(rows.map(r => r.outcome)).to.include.members(["forbidden", "invalid_argument", "kind_mismatch",
            "not_found"]);
        expect(JSON.stringify(rows)).not.to.contain("secret");
    });
});
