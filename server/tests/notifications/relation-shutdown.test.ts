import { Hocuspocus } from "@hocuspocus/server";
import { expect } from "chai";
import fs from "fs-extra";
import { strict as assert } from "node:assert";
import type * as Y from "yjs";
import { openDocumentDatabase } from "../../src/document-database.js";
import { JournalPersistence } from "../../src/document-journal.js";
import { OutlinerRelationService } from "../../src/mcp/relation-service.js";
import { createDocumentLoader } from "../../src/persistence.js";
import { AclStore, dbFile, tempDir } from "../server-create-table-fixture.js";
import { PROJECT, seedRuntimeProject, UID } from "./observation-runtime.fixture.js";

describe("Notification relation shutdown (#6238)", function() {
    it("releases each Grid write's table connection before shutdown and preserves the committed row", async () => {
        const dir = tempDir();
        const file = dbFile(dir);
        const persistence = new JournalPersistence(file);
        const host = new Hocuspocus({ extensions: [persistence] });
        const acl = new AclStore();
        acl.grant("projectUsers", PROJECT, UID);
        const relations = new OutlinerRelationService(host, acl.checkAccess);
        const room = `projects/${PROJECT}/tables/tasks`;
        try {
            const connections = await seedRuntimeProject(host, PROJECT, UID);
            const table = host.documents.get(room)!;
            expect(table.getConnectionsCount()).to.equal(1);
            const write = (column: string) => relations.writeRelation(UID, PROJECT, "tasks", {
                op: "UPDATE",
                rowId: "a",
                column,
                value: "Displayed bridge update",
            });
            try {
                expect((await write("title")).applied).to.equal(true);
                expect(table.getConnectionsCount()).to.equal(1);
                await assert.rejects(write("missing_column"), { code: "validation_failed" });
                expect(table.getConnectionsCount()).to.equal(1);
            } finally {
                await Promise.all(connections.map(connection => connection.disconnect()));
            }
            expect(table.getConnectionsCount()).to.equal(0);
            await host.destroy();
            expect(host.getDocumentsCount()).to.equal(0);
            expect(() => openDocumentDatabase(file, true)).to.throw(/locked/);
            persistence.db!.close();
            openDocumentDatabase(file, true).close();
            await persistence.onConfigure();
            const restored = (await createDocumentLoader(persistence)(room))!;
            expect(restored.getMap<Y.Map<string>>("data").get("a")!.get("title")).to.equal("Displayed bridge update");
        } finally {
            persistence.db?.close();
            await fs.remove(dir);
        }
    });
});
