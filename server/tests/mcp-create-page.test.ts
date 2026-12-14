import { expect } from "chai";
import fs from "fs-extra";
import type * as Y from "yjs";
import { Project } from "../src/schema/app-schema.js";
import {
    auditRecords,
    deferred,
    type McpTestServer,
    PROJECT as projectId,
    rpcClient,
    settleMicrotasks,
    startMcpTestServer,
    token,
    UID,
} from "./mcp-create-table-fixture.js";
import { projectState, restartFromStorage, stopTestServer, waitFor, withRoom } from "./server-create-table-fixture.js";

describe("MCP create_page", function() {
    this.timeout(60000);
    let f: McpTestServer;
    const room = `projects/${projectId}`;
    const input = (title = "計画 📝 %41") => ({ projectId, title, operationId: crypto.randomUUID() });
    const create = async (args: object, requestId?: string) =>
        (await f.mcp.call("create_page", args, { requestId })).payload;
    const list = async () => (await f.production.call("list_pages", { projectId })).payload.items;
    beforeEach(async () => {
        f = await startMcpTestServer();
    });
    afterEach(async () => f.stop());

    it("registers a strict write and rejects malformed arguments and read-only calls", async () => {
        const tool = (await f.production.rpc("tools/list", {})).tools.find((t: { name: string; }) =>
            t.name === "create_page"
        );
        expect(tool.inputSchema.additionalProperties).to.equal(false);
        expect(tool.outputSchema.additionalProperties).to.equal(false);
        expect(tool.annotations).to.include({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
        expect(tool._meta.securitySchemes[0].scopes).to.deep.equal(["outliner.read", "outliner.write"]);
        expect((await f.production.call("create_page", input(), { bearer: token(UID, "outliner.read") })).payload.code)
            .to.equal("forbidden");
        for (
            const extra of [{ uid: UID }, { author: "other" }, { operationId: " " }, { operationId: "x".repeat(201) },
                ...[" ", "-", ".", "..", "a/b", "a\n", "\rb", "\ud800"].map(title => ({ title }))]
        ) {
            expect((await create({ ...input(), ...extra })).code).to.equal("invalid_argument");
        }
        expect((await create(input("語".repeat(11000)))).code).to.equal("size_limit");
        expect(await list()).to.have.length(1);
    });

    it("appends one semantic page and reopens acknowledged SQLite state before shutdown", async () => {
        await withRoom(f.server.hocuspocus, room, doc => {
            const project = Project.fromDoc(doc);
            project.items.at(0)!.id = "public-first";
            project.addPage("Second", UID);
        });
        const before = await list();
        const state = () => withRoom(f.server.hocuspocus, room, projectState);
        const original = await state();
        const { payload: p } = await f.production.call("create_page", input("  計画 📝 %41  "));
        expect(p).to.include({ applied: true, replayed: false, dryRun: false, title: "計画 📝 %41" });
        expect(p.page).to.include({
            id: p.pageId,
            pageId: p.pageId,
            text: p.title,
            isPage: true,
            kind: "text",
            childCount: 0,
        });
        const copy = await restartFromStorage(f.dir, f.acl);
        try {
            const mcp = rpcClient(copy.server.server);
            const args = { projectId, itemId: p.pageId };
            expect((await mcp.call("get_item", args)).payload).to.deep.equal(p.page);
            expect((await mcp.call("get_subtree", args)).payload.root).to.deep.equal({ ...p.page, children: [] });
        } finally {
            await stopTestServer(copy.server);
            await fs.remove(copy.dir);
        }
        expect(await list()).to.deep.equal([...before, p.page]);
        const after = await state();
        const key = await withRoom(f.server.hocuspocus, room, doc => {
            const page = Project.fromDoc(doc).findPage(p.pageId)!;
            expect(page.author).to.equal(UID);
            return page.key;
        });
        delete (after.other.orderedTree as Record<string, unknown>)[key];
        expect(after).to.deep.equal(original);
    });

    it("previews without reserving, refuses intersecting spellings and retries refusals", async () => {
        const a = input(" %41 ");
        expect(await create({ ...a, dryRun: true })).to.deep.equal({
            applied: false,
            replayed: false,
            dryRun: true,
            wouldChange: true,
            title: "%41",
        });
        expect(f.kanbanStoreCalls).to.equal(0);
        expect(await list()).to.have.length(1);
        expect((await create(input("a"))).applied).to.equal(true);
        for (const title of [" plans ", "%50lans", "%20A%20", a.title]) {
            expect(await create({ ...a, title })).to.include({
                code: "validation_failed",
                reason: "page_title_conflict",
            });
        }
        expect((await create({ ...a, title: "%ZZ" })).applied).to.equal(true);
        expect((await create({ ...a, title: "other", dryRun: true })).wouldChange).to.equal(true);
        expect((await create(input("%25zz"))).reason).to.equal("page_title_conflict");
        expect(await list()).to.have.length(3);
    });

    it("refuses unavailable storage and ambiguous public IDs before effects", async () => {
        const db = f.server.persistence!.db;
        const pin = await f.server.hocuspocus.openDirectConnection(room, {});
        try {
            const project = Project.fromDoc(pin.document as unknown as Y.Doc);
            f.server.persistence!.db = undefined;
            try {
                expect((await f.production.call("create_page", input())).payload.code).to.equal("unavailable");
                expect(project.items.length).to.equal(1);
            } finally {
                f.server.persistence!.db = db;
            }
            const first = project.items.at(0)!;
            first.items.at(0)!.id = first.id;
            expect((await create(input())).reason).to.equal("ambiguous_item_id");
            expect(project.items.length).to.equal(1);
        } finally {
            await pin.disconnect();
        }
    });

    it("revalidates after admission and refuses stale and uninitialized rooms", async () => {
        f.acl.grant("projectUsers", "absent", UID);
        expect((await create({ ...input(), projectId: "absent" })).code).to.equal("not_found");
        const held = deferred(), release = deferred();
        f.seams.gate = async (id, n) => {
            if (n === 2 && id === "slow") {
                held.resolve();
                await release.promise;
            }
            if (n === 2 && id === "stale") f.server.hocuspocus.documents.delete(room);
        };
        const slow = create(input("Plan"), "slow");
        await held.promise;
        const fast = await create(input("PLAN"));
        release.resolve();
        expect(fast.applied).to.equal(true);
        expect((await slow).reason).to.equal("page_title_conflict");
        expect((await create(input(), "stale")).code).to.equal("unavailable");
        expect(await list()).to.have.length(2);
    });

    for (const unknown of [false, true]) {
        it(`joins pending requests and retains and audits applied=${unknown ? null : true}`, async () => {
            const held = deferred(), release = deferred(), a = input();
            let now = 0;
            f.seams.now = () => now;
            f.seams.afterStore = async () => {
                held.resolve();
                await release.promise;
                if (unknown) throw Error("lost ack");
            };
            const first = create(a);
            await held.promise;
            now = 400000;
            const retry = create(a, "retry");
            await waitFor(() => f.checks.has("retry"));
            await settleMicrotasks();
            expect((await create({ ...a, title: "different" })).reason).to.equal("operation_id_reused");
            release.resolve();
            const p = await first;
            expect(p).to.include({ applied: unknown ? null : true, replayed: false });
            if (unknown) expect(p.code).to.equal("internal_failure");
            expect(await retry).to.include({ pageId: p.pageId, replayed: true, applied: p.applied });
            now += 299999;
            expect(await create(a)).to.include({ pageId: p.pageId, replayed: true, applied: p.applied });
            expect(f.kanbanStoreCalls).to.equal(1);
            const pages = await list();
            expect(pages).to.have.length(2);
            expect(pages[1].id).to.equal(p.pageId);
            const rows = (await auditRecords([a.operationId])).filter(r => r.entity);
            expect(rows.map(r => r.replayed).sort()).to.deep.equal([false, true, true]);
            for (const row of rows) expect(row).to.include({ entity: `page:${p.pageId}`, applied: p.applied });
            expect(JSON.stringify(rows)).not.to.contain(a.title);
            now++;
            expect((await create(a)).reason).to.equal("page_title_conflict");
        });
    }

    it("withholds errors, previews and confirmed results after revocation", async () => {
        for (const extra of [{ title: "Plans" }, { dryRun: true }, {}]) {
            const a = { ...input(), ...extra };
            f.seams.gate = (_, n) => {
                if (n === 3) f.acl.revokeAll(projectId);
            };
            const denied = await create(a);
            expect(denied.code).to.equal("forbidden");
            expect(denied).not.to.have.any.keys("pageId", "reason", "title");
            expect((await create(a)).code).to.equal("forbidden");
            f.acl.grant("projectUsers", projectId, UID);
            f.seams.gate = undefined;
            if (!Object.keys(extra).length) {
                const p = await create(a);
                expect(p).to.include({ applied: true, replayed: true });
                expect((await auditRecords([a.operationId]))[0]).to.include({
                    applied: true,
                    entity: `page:${p.pageId}`,
                    outcome: "forbidden",
                });
            }
        }
    });
});
