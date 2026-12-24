import { Hocuspocus } from "@hocuspocus/server";
import { expect } from "chai";
import fs from "fs-extra";
import { JournalPersistence } from "../src/document-journal.js";
import { CreatePageTool } from "../src/mcp/create-page-tool.js";
import { OutlinerReadService } from "../src/mcp/outliner-read-service.js";
import { createDocumentStore } from "../src/persistence.js";
import { Project } from "../src/schema/app-schema.js";
import { releasePageRoomPin } from "./mcp-create-page-room-fixture.js";
import { PROJECT, UID } from "./mcp-create-table-fixture.js";
import { AclStore, dbFile, seedProject, tempDir } from "./server-create-table-fixture.js";

describe("MCP outline fixture shutdown (#6238)", () => {
    for (const replace of [false, true]) {
        it(`unloads both fixture rooms without storing after ${replace ? "acknowledged replacement and replay" : "exact-line insertion"}`, async () => {
            const dir = tempDir();
            const room = `projects/${PROJECT}`;
            const acl = new AclStore();
            acl.grant("projectUsers", PROJECT, UID);
            const db = new JournalPersistence(dbFile(dir));
            const other = new JournalPersistence(dir + "/other.sqlite");
            const host = new Hocuspocus({ extensions: [db] });
            const copy = new Hocuspocus({ extensions: [other] });
            try {
                await seedProject(host, PROJECT);
                await seedProject(copy, PROJECT);
                const pin = await host.openDirectConnection(room);
                const peer = await copy.openDirectConnection(room);
                const original = pin.document!;
                const replacement = peer.document!;
                const store = createDocumentStore(db);
                const tool = new CreatePageTool(host, acl.checkAccess, () => async (name, doc) => {
                    await store(name, doc);
                    if (replace) {
                        Project.fromDoc(replacement).addPage("Later room state", UID);
                        host.documents.set(room, replacement);
                    }
                });
                const args = { projectId: PROJECT, operationId: crypto.randomUUID() };
                if (replace) {
                    const input = { ...args, title: "Confirmed 日本語 %41" };
                    const first = await tool.create(UID, input);
                    expect(first.applied).to.equal(true);
                    expect(await tool.create(UID, input)).to.deep.equal({ ...first, replayed: true });
                } else {
                    const parent = Project.fromDoc(original).items.at(0)!.items.addNode(UID);
                    parent.id = "parent";
                    const reads = new OutlinerReadService(host, acl.checkAccess, async () => []);
                    const created = await tool.create(UID, {
                        ...args,
                        text: "  日本語 📝  ",
                        destination: { parentId: parent.id, position: { kind: "first" } },
                    });
                    expect(created.applied).to.equal(true);
                    if (!("itemId" in created) || !("node" in created)) throw new Error("Missing created item");
                    expect(await reads.getItem(UID, PROJECT, created.itemId)).to.deep.equal(created.node);
                }
                const bytes = () =>
                    [db, other].map(p => p.db!.prepare("SELECT data FROM documents WHERE name = ?").get(room));
                const stored = bytes();
                host.documents.set(room, original);
                await Promise.all([releasePageRoomPin(pin), releasePageRoomPin(peer)]);
                expect([original, replacement].map(doc => doc.getConnectionsCount())).to.deep.equal([0, 0]);
                expect([host, copy].map(h => h.getDocumentsCount())).to.deep.equal([0, 0]);
                await Promise.all([host.destroy(), copy.destroy()]);
                expect(bytes()).to.deep.equal(stored);
            } finally {
                db.db?.close();
                other.db?.close();
                await fs.remove(dir);
            }
        });
    }
});
