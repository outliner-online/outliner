import { expect } from "chai";
import * as Y from "yjs";
import { type Item, Project } from "../src/schema/app-schema.js";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import { auditRecords, deferred, PROJECT as projectId, settleMicrotasks, UID } from "./mcp-create-table-fixture.js";
import { waitFor } from "./server-create-table-fixture.js";

describe("edit_item_text delivery", function() {
    this.timeout(60000);
    let t: Awaited<ReturnType<typeof pageRoomFixture>>, item: Item, page: Item;
    const name = "edit_item_text";
    const args = () => ({
        projectId,
        itemId: item.id,
        operationId: crypto.randomUUID(),
        edits: [{ oldText: "a", newText: "private" }],
    });
    const call = async (input: object, requestId?: string) => (await t.f.mcp.call(name, input, { requestId })).payload;
    const read = async () => (await t.f.production.call("get_item", { projectId, itemId: item.id })).payload;
    beforeEach(async () => {
        t = await pageRoomFixture();
        page = Project.fromDoc(t.original).items.at(0)!;
        item = page.items.addNode(UID);
        item.updateText("ab");
    });
    afterEach(async () => t.stop());

    it("reserves only the validated no-op and leaves history and stale checkboxes alone", async () => {
        page.updateText("[ ] Page");
        page.items.addNode(UID).updateText("[x] Done");
        const input = { ...args(), edits: [{ oldText: "a", newText: "" }, { oldText: "b", newText: "ab" }] };
        const history = new Y.UndoManager(t.original.getMap("orderedTree"));
        const state = Y.encodeStateAsUpdate(t.original);
        expect(await call({ ...input, dryRun: true })).to.include({ wouldChange: false, text: "ab", dryRun: true });
        const p = await call(input);
        expect(p).to.include({ applied: false, dryRun: false, text: "ab", revision: (await read()).revision });
        expect(history.canUndo()).to.equal(false);
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        item.updateText("gone");
        expect(await call(input)).to.deep.equal({ ...p, replayed: true });
        expect(t.f.kanbanStoreCalls).to.equal(0);
        history.destroy();
    });

    it("matches after the last access check and retries a pre-effect failure", async () => {
        const input = args(), held = deferred(), resume = deferred();
        t.f.seams.gate = async (id, n) => {
            if (id === "slow" && n === 2) {
                held.resolve();
                await resume.promise;
            }
        };
        const pending = call(input, "slow");
        await held.promise;
        item.updateText("peer");
        item.addTag("keep");
        expect((await read()).text).to.equal("peer");
        const state = Y.encodeStateAsUpdate(t.original);
        resume.resolve();
        expect(await pending).to.include({ code: "validation_failed", reason: "text_not_found" });
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
        expect(t.f.kanbanStoreCalls).to.equal(0);
        item.updateText("peer a");
        expect(await call(input)).to.include({ text: "peer private", replayed: false });
        expect(item.tags).to.deep.equal(["keep"]);
    });

    it("refuses unavailable persistence and a displaced document", async () => {
        const { server, production, seams } = t.f;
        const state = Y.encodeStateAsUpdate(t.original), db = server.persistence!.db;
        try {
            server.persistence!.db = undefined;
            expect((await production.call(name, args())).payload.code).to.equal("unavailable");
        } finally {
            server.persistence!.db = db;
        }
        seams.gate = async (_, n) => {
            if (n === 2) await t.replace();
        };
        expect((await call(args())).code).to.equal("unavailable");
        expect(Y.encodeStateAsUpdate(t.original)).to.deep.equal(state);
    });

    it("retains uncertainty when publication observers throw", async () => {
        const input = args();
        t.original.once("update", () => {
            throw Error("observer failed");
        });
        expect(await call(input)).to.include({ applied: null, reason: "publication_unknown" });
        expect(await call(input)).to.include({ applied: null, replayed: true });
        expect(item.text).to.equal("privateb");
    });

    it("stops at a parent without checkbox children or without a checkbox prefix", async () => {
        page.updateText("[ ] Page");
        page.items.addNode(UID).updateText("[x] Done");
        const parent = page.items.addNode(UID);
        parent.updateText("[x] Parent");
        item = parent.items.addNode(UID);
        item.updateText("[ ] Task");
        expect((await call({ ...args(), edits: [{ oldText: "[ ] ", newText: "" }] })).text).to.equal("Task");
        expect(page.text).to.equal("[ ] Page");
        parent.updateText("plain");
        expect((await call(args())).text).to.equal("Tprivatesk");
        expect(page.text).to.equal("[ ] Page");
    });

    for (const lost of [false, true]) {
        it(lost ? "retains unknown publication" : "retains the acknowledged operation snapshot", async () => {
            const input = args(), held = deferred(), resume = deferred();
            t.f.seams.afterStore = async () => {
                held.resolve();
                await resume.promise;
                if (lost) throw Error("lost acknowledgement");
            };
            let replies = 0;
            const send = (id: string) => call(input, id).finally(() => replies++);
            const first = send("first");
            await held.promise;
            const p = await read();
            expect(p.text).to.equal("privateb");
            const join = send("join");
            await waitFor(() => t.f.checks.has("join"));
            await settleMicrotasks();
            item.updateText("privateb!");
            const q = await read();
            expect(q.revision).not.to.equal(p.revision);
            expect(await call({ ...input, edits: [] })).to.include({ code: "invalid_argument" });
            expect((await call({ ...input, edits: [{ oldText: "b", newText: "" }] })).reason).to.equal(
                "operation_id_reused",
            );
            expect(replies).to.equal(0);
            resume.resolve();
            const result = await first;
            expect(result).to.include(lost
                ? { applied: null, reason: "publication_unknown", code: "internal_failure" }
                : { applied: true, text: p.text, revision: p.revision });
            for (const r of [await join, await call(input)]) {
                expect(r).to.include({ applied: result.applied, replayed: true });
                if (lost) expect(r.reason).to.equal(result.reason);
                else expect(r).to.deep.equal({ ...result, replayed: true });
            }
            expect(await read()).to.deep.equal(q);
            expect(t.f.kanbanStoreCalls).to.equal(1);
            t.f.acl.revokeAll(projectId);
            const denied = await call(input);
            expect(denied.code).to.equal("forbidden");
            expect(denied).not.to.have.any.keys("text", "revision", "applied");
            const rows = await auditRecords([input.operationId]);
            expect(rows).to.have.length(6);
            expect(rows.filter(r => r.replayed).map(r => r.applied)).to.deep.equal([result.applied, result.applied]);
            expect(JSON.stringify(rows)).not.to.contain("private");
        });
    }
});
