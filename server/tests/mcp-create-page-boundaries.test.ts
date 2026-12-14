import { expect } from "chai";
import * as Y from "yjs";
import { createDocumentStore } from "../src/persistence.js";
import { Project } from "../src/schema/app-schema.js";
import { pageRoomFixture } from "./mcp-create-page-room-fixture.js";
import { auditRecords, PROJECT as projectId } from "./mcp-create-table-fixture.js";

describe("MCP create_page unconfirmed boundaries", function() {
    this.timeout(60000);
    let t: Awaited<ReturnType<typeof pageRoomFixture>>;
    beforeEach(async () => {
        t = await pageRoomFixture();
    });
    afterEach(async () => t.stop());

    it("refuses a genuinely replaced room before application without writing either document", async () => {
        const { f, original, replacement } = t;
        const args = { projectId, title: "Must not publish", operationId: crypto.randomUUID() };
        const before = t.bytes();
        const oldState = Y.encodeStateAsUpdate(original);
        f.seams.gate = async (_, n) => {
            if (n === 2) await t.replace();
        };
        const refused = (await f.mcp.call("create_page", args)).payload;
        expect(refused.code).to.equal("unavailable");
        expect(refused).not.to.have.any.keys("pageId", "title");
        expect(f.kanbanStoreCalls).to.equal(0);
        expect(Project.fromDoc(original).items.length).to.equal(1);
        expect(Project.fromDoc(replacement).items.length).to.equal(2);
        expect(Y.encodeStateAsUpdate(original)).to.deep.equal(oldState);
        expect(t.bytes()).to.deep.equal(before);
        expect((await auditRecords([args.operationId])).map(r => [r.applied, r.replayed, r.entity, r.outcome]))
            .to.deep.equal([[false, false, undefined, "unavailable"]]);
    });

    it("retains unknown when the real storage readback is superseded before acknowledgement", async () => {
        const { f, original, replacement } = t;
        const args = { projectId, title: "Unconfirmed candidate", operationId: crypto.randomUUID() };
        const persistence = f.server.persistence!;
        const fetch = persistence.configuration.fetch;
        const store = createDocumentStore(persistence);
        let intercepted = 0;
        let acknowledged = 0;
        let replacementAcknowledged = false;
        f.seams.afterStore = () => {
            acknowledged++;
        };
        // Interpose at the adapter readback, but perform BOTH writes and the
        // read through production persistence. The replacement wins before
        // DocumentStore can acknowledge the candidate's exact bytes.
        persistence.configuration.fetch = async payload => {
            if (payload.documentName === t.room && intercepted === 0) {
                intercepted++;
                const written = new Y.Doc();
                Y.applyUpdate(written, t.bytes());
                expect(Project.fromDoc(written).items.at(1)!.text).to.equal(args.title);
                written.destroy();
                await t.replace();
                await store(t.room, replacement);
                replacementAcknowledged = true;
            }
            return fetch.call(persistence.configuration, payload);
        };
        try {
            const first = (await f.mcp.call("create_page", args)).payload;
            expect(first).to.include({ code: "internal_failure", applied: null, replayed: false });
            expect(first.pageId).to.be.a("string");
            const beforeReplay = t.bytes();
            const replay = (await f.mcp.call("create_page", args)).payload;
            expect(replay).to.deep.equal({ ...first, replayed: true, requestId: replay.requestId });
            expect(intercepted).to.equal(1);
            expect(replacementAcknowledged).to.equal(true);
            expect(acknowledged).to.equal(0);
            expect(f.kanbanStoreCalls).to.equal(0);
            expect(t.bytes()).to.deep.equal(beforeReplay);
            expect(Project.fromDoc(original).findPage(first.pageId)!.text).to.equal(args.title);
            expect(Project.fromDoc(replacement).findPage(first.pageId)).to.equal(undefined);
            const stored = new Y.Doc();
            Y.applyUpdate(stored, beforeReplay);
            expect(Project.fromDoc(stored).items.length).to.equal(2);
            expect(Project.fromDoc(stored).findPage(first.pageId)).to.equal(undefined);
            stored.destroy();
            const rows = await auditRecords([args.operationId]);
            expect(rows.map(r => [r.applied, r.replayed, r.entity, r.outcome])).to.deep.equal([
                [null, false, `page:${first.pageId}`, "internal_failure"],
                [null, true, `page:${first.pageId}`, "internal_failure"],
            ]);
            expect(JSON.stringify(rows)).not.to.contain(args.title);
        } finally {
            persistence.configuration.fetch = fetch;
        }
    });
});
