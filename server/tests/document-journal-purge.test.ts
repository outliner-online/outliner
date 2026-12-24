import { Hocuspocus } from "@hocuspocus/server";
import { expect } from "chai";
import fs from "fs-extra";
import { strict as assert } from "node:assert";
import * as Y from "yjs";
import { loadConfig } from "../src/config.js";
import { createDocumentLoader, createDocumentStore, createPersistence } from "../src/persistence.js";
import { change, project, purge, room, submission } from "./document-journal-fixture.js";
import { dbFile, tempDir } from "./server-create-table-fixture.js";

const otherRoom = "projects/other-project";
describe("Production document journal (#6238)", function() {
    this.timeout(30000);
    const dir = tempDir();
    let server: Hocuspocus;
    let close: () => Promise<void>;
    const open = async () => {
        const persistence = (await createPersistence(loadConfig({ DATABASE_PATH: dir })))!;
        server = new Hocuspocus({ extensions: [persistence] });
        close = async () => {
            await server.destroy();
            persistence.db!.close();
        };
        return persistence;
    };
    const reopen = async () => {
        await close();
        return open();
    };
    after(async () => {
        await close();
        await fs.remove(dir);
    });

    it("REQ-001/002/004 retains exact ordered mixed-actor evidence across checkpoint, retry, restart and purge", async () => {
        let persistence = await open();
        const doc = new Y.Doc();
        doc.getText("body").insert(0, "baseline");
        await createDocumentStore(persistence)(room, doc);
        const stale = (await createDocumentLoader(persistence)(room))!;
        const insert = change(doc, () => doc.getText("body").insert(8, "!"));
        const remove = change(doc, () => doc.getText("body").delete(0, 1));
        const entries = [submission("first", insert, { receivedAt: 100 }), submission("second", remove, {
            actorId: "agent-1",
            actorType: "agent",
            principal: "uid-agent",
            receivedAt: 101,
        }), submission("third", insert, { actorId: "system", actorType: "system", principal: null, receivedAt: 102 })];
        const sequences = entries.map(entry => persistence.append(project, room, entry));
        expect(sequences).to.deep.equal([1, 2, 3]);
        expect(persistence.append(project, room, { ...entries[0], receivedAt: 200 })).to.equal(1);
        for (const altered of [{ actorId: "different" }, { actorType: "agent" as const }, { principal: null }, {
            principal: "other",
        }, { source: "other" }, { update: remove }]) {
            expect(() => persistence.append(project, room, { ...entries[0], ...altered })).to.throw(
                "Conflicting submission identity",
            );
        }
        persistence.append("other-project", otherRoom, entries[0]);
        const replay = (await createDocumentLoader(persistence)(room))!;
        expect(replay.getText("body").toString()).to.equal("aseline!");
        // Replace the snapshot with a stale copy from before any accepted update.
        await createDocumentStore(persistence)(room, stale);
        persistence = await reopen();
        const journal = persistence.readJournal(project, room);
        expect(journal.baselineVerified).to.equal(false);
        expect(journal.checkpointSequence).to.equal(3);
        expect(journal.records).to.deep.equal(
            entries.map((entry, i) => ({
                ...entry,
                update: Buffer.from(entry.update),
                sequence: i + 1,
                principalUnknown: entry.principal === null,
            })),
        );
        expect((await createDocumentLoader(persistence)(room))!.getText("body").toString()).to.equal("aseline!");
        expect(() => persistence.readJournal("other-project", room)).to.throw("Invalid document scope");
        const sibling = room + "/tables/retained";
        persistence.append(project, sibling, submission("retained", Y.encodeStateAsUpdate(doc)));
        const retained = persistence.readJournal(project, sibling);
        const other = persistence.readJournal("other-project", otherRoom);
        const file = dbFile(dir);
        const alias = dir + "/alias.sqlite";
        fs.symlinkSync(file, alias);
        const connection = await server.openDirectConnection(room, {});
        expect(purge(alias, project, room).status).to.equal(1);
        expect(persistence.readJournal(project, room)).to.deep.equal(journal);
        expect(persistence.db!.prepare("SELECT * FROM retired_room_keys").all()).to.deep.equal([]);
        expect(persistence.db!.prepare("SELECT * FROM purged_documents").all()).to.deep.equal([]);
        await connection.disconnect();
        persistence.db!.exec(
            "CREATE TRIGGER deny_purge BEFORE DELETE ON documents BEGIN SELECT RAISE(ABORT, 'denied'); END",
        );
        await close();
        expect(purge(file, project, room).status).to.equal(1);
        persistence = await open();
        expect(persistence.readJournal(project, room)).to.deep.equal(journal);
        await createDocumentStore(persistence)(room, stale);
        persistence.db!.exec("DROP TRIGGER deny_purge");
        await close();
        expect(purge(file, "other-project", room).status).to.equal(1);
        expect(purge(file, project, sibling + "?alias").status).to.equal(1);
        const result = purge(alias, project, room);
        expect(result.status, result.stderr).to.equal(0);
        expect(result.stdout).to.equal("");
        persistence = await open();
        expect(await createDocumentLoader(persistence)(room)).to.equal(undefined);
        expect(persistence.readJournal(project, room).records).to.deep.equal([]);
        expect(persistence.readJournal("other-project", otherRoom)).to.deep.equal(other);
        expect(persistence.readJournal(project, sibling)).to.deep.equal(retained);
        expect((await createDocumentLoader(persistence)(sibling))!.getText("body").toString()).to.equal("aseline!");
        await assert.rejects(createDocumentStore(persistence)(room, stale), /permanently purged/);
        expect(() => persistence.append(project, room, entries[0])).to.throw("permanently purged");
        await assert.rejects(server.openDirectConnection(room, {}), /permanently purged/);
        persistence = await reopen();
        expect(await createDocumentLoader(persistence)(room)).to.equal(undefined);
        expect(persistence.readJournal(project, room).records).to.deep.equal([]);
    });
});
