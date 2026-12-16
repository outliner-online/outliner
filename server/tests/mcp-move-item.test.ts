import { expect } from "chai";
import fs from "fs-extra";
import * as Y from "yjs";
import { Item, Project } from "../src/schema/app-schema.js";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import {
    auditRecords,
    deferred,
    PROJECT as projectId,
    rpcClient,
    settleMicrotasks,
    token,
    UID,
} from "./mcp-create-table-fixture.js";
import { restartFromStorage, stopTestServer, waitFor } from "./server-create-table-fixture.js";

describe("move_item HTTP", function() {
    this.timeout(60000);
    let t: Awaited<ReturnType<typeof pageRoomFixture>>,
        project: Project,
        page: Item,
        parent: Item,
        a: Item,
        b: Item,
        child: Item;
    const name = "move_item";
    const move = (to = parent, kind = "after", source = a, anchor = b) => ({
        projectId,
        operationId: crypto.randomUUID(),
        itemId: source.id,
        expectedParentId: new Item(source.ydoc, source.tree, source.parent!.parentKey).id,
        destination: {
            parentId: to.id,
            position: ["before", "after"].includes(kind) ? { kind, itemId: anchor.id } : { kind },
        },
    });
    const call = async (args: object, requestId?: string) => (await t.f.mcp.call(name, args, { requestId })).payload;
    const ids = (node: Item) => Array.from(node.items, i => i.id);
    const text = (i: Item) => i.yMap.get("text") as Y.Text;
    beforeEach(async () => {
        t = await pageRoomFixture();
        project = Project.fromDoc(t.original);
        page = project.items.at(0)!;
        parent = page.items.addNode(UID, 0);
        parent.id = "parent";
        a = parent.items.addNode(UID);
        a.id = "A";
        a.updateText("private");
        child = a.items.addNode(UID);
        child.updateText("nested");
        b = parent.items.addNode(UID);
        b.id = "B";
    });
    afterEach(async () => t.stop());

    it("advertises strict scoped writes and refuses invalid requests without updates", async () => {
        const api = t.f.production;
        const tool = (await api.rpc("tools/list", {})).tools.find((v: { name: string; }) => v.name === name);
        expect(tool._meta.securitySchemes[0].scopes).to.deep.equal(["outliner.read", "outliner.write"]);
        expect(tool.inputSchema.properties.operationId.maxLength).to.equal(200);
        expect(tool.annotations.readOnlyHint).to.equal(false);
        for (const schema of [tool.inputSchema, tool.outputSchema]) expect(schema.additionalProperties).to.equal(false);
        const args = move(), state = Y.encodeStateAsUpdate(t.original);
        for (const extra of [{ extra: true }, { operationId: " " }, { operationId: "a".repeat(201) }, {
            destination: { ...args.destination, position: { kind: "last", itemId: b.id } },
        }]) {
            expect((await call({ ...args, ...extra })).code).to.equal("invalid_argument");
        }
        expect((await call({ ...args, extra: "語".repeat(11000) })).code).to.equal("size_limit");
        expect((await api.call(name, args, { bearer: token(UID, "outliner.read") })).payload.code).to.equal(
            "forbidden",
        );
        for (const input of [move(child, "first"), move(a, "last"), move(parent, "before", a, a), {
            ...args,
            itemId: page.id,
        }]) {
            expect((await call(input)).code).to.equal("validation_failed");
        }
        expect((await call({ ...args, itemId: a.key })).code).to.equal("not_found");
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        child.id = b.id;
        expect((await call(args)).reason).to.equal("ambiguous_item_id");
    });

    it("counts operation ID length in Unicode code points", async () => {
        const state = Y.encodeStateAsUpdate(t.original);
        const submit = async (length: number) =>
            (await t.f.production.call(name, { ...move(), operationId: "😀".repeat(length) })).payload;
        expect((await submit(201)).code).to.equal("invalid_argument");
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        expect((await submit(200)).applied).to.equal(true);
        expect(ids(parent)).to.deep.equal(["B", "A"]);
    });

    it("reports duplicate neighbor IDs without treating them as requested anchors", async () => {
        const p = project.addPage("P", UID);
        const first = p.items.addNode(UID);
        p.items.addNode(UID).id = b.id;
        const state = Y.encodeStateAsUpdate(t.original);
        const noop = await call(move(p, "first", first));
        expect(noop.applied).to.equal(false);
        expect(noop.to.nextItemId).to.equal(b.id);
        expect(ids(p)).to.deep.equal([first.id, b.id]);
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        expect(t.f.kanbanStoreCalls).to.equal(0);

        const moved = await call(move(p, "last", first));
        expect(moved.applied).to.equal(true);
        expect(moved.to.previousItemId).to.equal(b.id);
        expect(ids(p)).to.deep.equal([b.id, first.id]);
    });

    it("reports current neighbors and leaves no-op and preview entirely untouched", async () => {
        parent.items.addNode(UID).id = "C";
        const edges = () =>
            Array.from(parent.items).filter(i => i.id !== "A").map(i =>
                t.original.getMap<Y.Map<unknown>>("orderedTree").get(i.key)!.get("_parentHistory") as Y.Map<unknown>
            );
        const otherOrders = edges().map(edge => edge.get(parent.key));
        for (const [kind, order] of [["last", "BCA"], ["before", "ABC"], ["after", "BAC"], ["first", "ABC"]]) {
            const p = (await t.f.production.call(name, move(parent, kind))).payload;
            expect(p).to.include({ applied: true, itemId: a.id });
            expect(ids(parent).join("")).to.equal(order);
            edges().forEach((edge, j) => expect(edge.get(parent.key)).to.equal(otherOrders[j]));
            const i = order.indexOf("A");
            expect(p.to).to.deep.equal({
                parentId: parent.id,
                pageId: page.id,
                previousItemId: order[i - 1] ?? null,
                nextItemId: order[i + 1] ?? null,
            });
        }
        const history = new Y.UndoManager(t.original.getMap("orderedTree"));
        const state = Y.encodeStateAsUpdate(t.original), args = move(), noop = move(parent, "first");
        expect(await call({ ...args, dryRun: true })).to.include({ wouldChange: true, applied: false, dryRun: true });
        expect(await call(noop)).to.include({ applied: false, replayed: false });
        expect(history.canUndo()).to.equal(false);
        expect(t.f.kanbanStoreCalls).to.equal(0);
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        expect((await call(args)).applied).to.equal(true);
        expect(await call(noop)).to.include({ applied: false, replayed: true });
        history.destroy();
    });

    it("converges with disconnected source and descendant edits and restores the moved subtree from SQLite", async () => {
        const dest = project.addPage("Other", UID);
        a.addTag("keep");
        a.addComment(UID, "comment");
        a.toggleVote(UID);
        a.addAttachment("https://example.org/keep");
        const metadata = a.yMap.toJSON();
        const peer = new Y.Doc();
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(t.original));
        const replica = Project.fromDoc(peer), other = replica.items.at(0)!.items.at(0)!.items.at(0)!;
        const copies = [a, other].map(i =>
            [i, i.items.at(0)!].map(n => ({ map: n.yMap, value: text(n), key: n.key, id: n.id }))
        );
        for (const n of copies[1]) n.value.insert(0, "peer ");
        const p = (await t.f.production.call(name, move(dest, "last"))).payload;
        expect(p.to).to.include({ parentId: dest.id, pageId: dest.id });
        expect(ids(dest)).to.deep.equal(["A"]);
        expect(dest.items.at(0)!.yMap.toJSON()).to.deep.equal(metadata);
        expect([a.text, child.text]).to.deep.equal(["private", "nested"]);
        expect(ids(replica.items.at(1)!)).to.deep.equal([]);
        expect(copies[1].map(n => n.value.toString())).to.deep.equal(["peer private", "peer nested"]);
        const copy = await restartFromStorage(t.f.dir, t.f.acl);
        try {
            const api = rpcClient(copy.server.server);
            const { root } = (await api.call("get_subtree", { projectId, itemId: a.id })).payload;
            expect(root).to.include({ id: a.id, parentId: dest.id, pageId: dest.id, text: "private" });
            expect(root.children).to.have.length(1);
            expect(root.children[0]).to.include({ id: child.id, parentId: a.id, pageId: dest.id, text: "nested" });
        } finally {
            await stopTestServer(copy.server);
            await fs.remove(copy.dir);
        }
        const remote = Y.encodeStateAsUpdate(peer);
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(t.original));
        Y.applyUpdate(t.original, remote);
        for (const [i, doc] of [project, replica].entries()) {
            const moved = doc.items.at(1)!.items.at(0)!;
            expect(moved.tags).to.deep.equal(["keep"]);
            for (const [j, node] of [moved, moved.items.at(0)!].entries()) {
                const saved = copies[i][j];
                expect(node.yMap).to.equal(saved.map);
                expect(text(node)).to.equal(saved.value);
                expect([node.id, node.key, node.text]).to.deep.equal([saved.id, saved.key,
                    j ? "peer nested" : "peer private"]);
            }
        }
        peer.destroy();
    });
    it("enforces Layout membership and preserves visual definitions", async () => {
        const l = page.items.addNode(UID), r = page.items.addNode(UID), grid = page.items.addNode(UID);
        l.componentType = r.componentType = "layout";
        grid.componentType = "yjstable";
        grid.yjsGridId = "grid-existing";
        const grids = t.original.getMap<Y.Map<unknown>>("yjsGrids");
        const definition = new Y.Map<unknown>();
        definition.set("name", "Existing grid");
        definition.set("query", "SELECT 1 AS value");
        definition.set("components", new Y.Map());
        grids.set("grid-existing", definition);
        const defs = grids.toJSON();
        for (const input of [move(l, "last"), move(l, "last", r), move(grid, "last")]) {
            expect((await call(input)).code).to.equal("kind_mismatch");
        }
        grid.columnSpan = 1.5;
        expect((await call(move(l, "last", grid))).columnSpan).to.equal(12);
        grid.columnSpan = 5;
        expect((await call(move(r, "last", grid))).columnSpan).to.equal(5);
        const leaf = r.items.addNode(UID);
        leaf.componentType = "diagram";
        grid.columnSpan = 13;
        expect((await call(move(r, "last", grid))).columnSpan).to.equal(13);
        expect((await call(move(page, "first", grid))).applied).to.equal(true);
        expect(grid.columnSpan).to.equal(undefined);
        expect(page.items.at(0)!.yjsGridId).to.equal("grid-existing");
        expect(grids.get("grid-existing")).to.equal(definition);
        expect(grids.toJSON()).to.deep.equal(defs);
    });

    it("rolls up both branches in one update through an already correct parent", async () => {
        page.updateText("[ ] Old");
        parent.updateText("[x] Parent");
        a.updateText("[ ] Todo");
        b.updateText("[x] Done");
        const dest = project.addPage("[x] New", UID);
        const target = dest.items.addNode(UID);
        target.updateText("[x] Target");
        let updates = 0;
        t.original.on("update", () => updates++);
        const args = move(target, "first");
        expect((await call({ ...args, dryRun: true })).rollup).to.have.length(3);
        expect(updates).to.equal(0);
        expect((await call(args)).applied).to.equal(true);
        expect(updates).to.equal(1);
        expect([page.text, parent.text, target.text, dest.text]).to.deep.equal(["[x] Old", "[x] Parent", "[ ] Target",
            "[ ] New"]);
    });

    it("keeps a shared ancestor unchanged when the unchecked child switches branches", async () => {
        page.updateText("[ ] Page");
        parent.updateText("[ ] Left");
        a.updateText("[ ] Todo");
        b.updateText("[x] Done");
        const right = page.items.addNode(UID);
        right.updateText("[x] Right");
        const before = page.yMap.toJSON();
        const args = move(right, "last");
        expect((await call(args)).rollup).to.have.length(2);
        expect([parent.text, right.text]).to.deep.equal(["[x] Left", "[ ] Right"]);
        expect(page.yMap.toJSON()).to.deep.equal(before);
    });

    it("refuses missing storage and replaced rooms before effects", async () => {
        const { server, production, seams } = t.f, args = move(), state = Y.encodeStateAsUpdate(t.original);
        const db = server.persistence!.db;
        try {
            server.persistence!.db = undefined;
            expect((await production.call(name, args)).payload.code).to.equal("unavailable");
        } finally {
            server.persistence!.db = db;
        }
        seams.gate = async (_, n) => {
            if (n === 2) await t.replace();
        };
        expect((await call(args)).code).to.equal("unavailable");
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
    });

    it("follows a relocated destination and audits acknowledgement despite disclosure revocation", async () => {
        const dest = project.addPage("Other", UID), args = move(b, "first");
        expect((await call({ ...args, dryRun: true })).to.pageId).to.equal(page.id);
        project.tree.moveChildToParent(b.key, dest.key);
        t.f.seams.afterStore = async () => {
            t.f.acl.revokeAll(projectId);
        };
        const denied = await call(args);
        expect(denied.code).to.equal("forbidden");
        expect(denied).not.to.have.any.keys("from", "to", "applied");
        expect(ids(b)).to.deep.equal([a.id]);
        expect((await auditRecords([args.operationId])).at(-1)).to.include({ applied: true, outcome: "forbidden" });
        t.f.acl.grant("projectUsers", projectId, UID);
        const replay = await call(args);
        expect(replay.to.pageId).to.equal(dest.id);
        expect(replay.replayed).to.equal(true);
    });

    for (const scenario of ["source", "anchor", "deleted", "returned"]) {
        it("rechecks " + scenario + " after final authorization", async () => {
            const held = deferred(), resume = deferred(), args = move();
            t.f.seams.gate = async (id, n) => {
                if (id === "slow" && n === 2) {
                    held.resolve();
                    await resume.promise;
                }
            };
            const pending = call(args, "slow");
            await held.promise;
            const tree = project.tree;
            if (scenario === "deleted") tree.deleteNodeAndDescendants(b.key);
            else if (scenario === "anchor") tree.moveChildToParent(b.key, page.key);
            else {
                tree.moveChildToParent(a.key, page.key);
                if (scenario === "source") tree.deleteNodeAndDescendants(parent.key);
                else {
                    tree.moveChildToParent(a.key, parent.key);
                    tree.setNodeBefore(a.key, b.key);
                    a.updateText("changed");
                    parent.items.addNode(UID);
                }
            }
            const state = Y.encodeStateAsUpdate(t.original);
            resume.resolve();
            const p = await pending;
            if (scenario === "returned") {
                expect(p.applied).to.equal(true);
                expect(a.text).to.equal("changed");
                return;
            }
            if (scenario === "deleted") expect(p.code).to.equal("not_found");
            else {
                expect(p).to.include({
                    code: "stale_revision",
                    reason: scenario === "source" ? "source_parent_changed" : "destination_changed",
                });
            }
            expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        });
    }

    it("retains the original placement for five minutes from settlement", async () => {
        let clock = 0;
        t.f.seams.now = () => clock;
        t.f.seams.afterStore = async () => {
            clock = 400000;
        };
        const args = move(page, "last");
        expect((await call(args)).applied).to.equal(true);
        clock += 299999;
        expect((await call(args)).replayed).to.equal(true);
        clock++;
        expect((await call(args)).reason).to.equal("source_parent_changed");
    });

    for (const lost of [false, true]) {
        it("joins pending storage and replays " + (lost ? "unknown" : "confirmed") + " placement", async () => {
            const held = deferred(), resume = deferred(), args = move(page, "last");
            t.f.seams.afterStore = async () => {
                held.resolve();
                await resume.promise;
                if (lost) throw Error("lost");
            };
            let replies = 0;
            const send = (id: string) => call(args, id).finally(() => replies++);
            const first = send("first");
            await held.promise;
            expect(ids(page).at(-1)).to.equal(a.id);
            const join = send("join");
            await waitFor(() => t.f.checks.has("join"));
            await settleMicrotasks();
            expect((await call({ ...args, expectedParentId: page.id })).reason).to.equal("operation_id_reused");
            expect(replies).to.equal(0);
            project.tree.moveChildToParent(a.key, b.key);
            resume.resolve();
            const result = await first;
            expect(result).to.include(lost ? { applied: null, code: "internal_failure" } : { applied: true });
            for (const p of [result, await join, await call(args)]) {
                expect(p).to.include({ itemId: a.id, applied: result.applied, replayed: p !== result });
                expect(p.to.parentId).to.equal(page.id);
            }
            expect(ids(b)).to.deep.equal(["A"]);
            expect(t.f.kanbanStoreCalls).to.equal(1);
            t.f.acl.revokeAll(projectId);
            expect((await call(args)).code).to.equal("forbidden");
            const rows = await auditRecords([args.operationId]);
            expect(rows.filter(r => r.replayed).map(r => r.applied)).to.deep.equal([result.applied, result.applied]);
            expect(JSON.stringify(rows)).not.to.contain("private");
        });
    }
});
