import { Hocuspocus } from "@hocuspocus/server";
import Database from "better-sqlite3";
import { expect } from "chai";
import fs from "fs-extra";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import * as Y from "yjs";
import { openDocumentDatabase } from "../src/document-database.js";
import { JournalPersistence } from "../src/document-journal.js";
import { createDocumentLoader, createDocumentStore } from "../src/persistence.js";
import { purge, submission } from "./document-journal-fixture.js";
import { dbFile, tempDir } from "./server-create-table-fixture.js";

describe("SQLite source retirement (#6238)", function() {
    this.timeout(30000);
    let dir: string;
    let file: string;
    let writer: JournalPersistence;
    beforeEach(async () => {
        dir = tempDir();
        file = dbFile(dir);
        writer = new JournalPersistence(file);
        await writer.onConfigure();
    });
    afterEach(async () => {
        writer.db?.close();
        await fs.remove(dir);
    });

    const seed = (name: string, value: string) => {
        const doc = new Y.Doc();
        doc.getText().insert(0, value);
        const entry = submission(value, Y.encodeStateAsUpdate(doc));
        writer.append("p", name, entry);
        return entry;
    };

    it("REQ-001/004 distinguishes existing raw rooms, retires only the explicit target and rejects new aliases", async () => {
        const exact = "/projects/%70/tables/%74?legacy";
        const sibling = "projects/p/tables/t";
        const entry = seed(exact, "old");
        seed(sibling, "distinct");
        const retained = writer.readJournal("p", sibling);
        const stale = (await createDocumentLoader(writer)(exact))!;
        writer.db!.close();
        expect(purge(file, "p", exact).status).to.equal(1);
        expect(purge(file, "q", exact, "--preserve-other-spellings").status).to.equal(1);
        expect(purge(file, "p", "projects/p/tables/%74", "--preserve-other-spellings").status).to.equal(1);
        await writer.onConfigure();
        expect((await createDocumentLoader(writer)(exact))!.getText().toString()).to.equal("old");
        expect(writer.db!.prepare("SELECT * FROM retired_room_keys").all()).to.deep.equal([]);
        writer.db!.close();
        expect(purge(file, "p", exact, "--preserve-other-spellings").status).to.equal(0);
        await writer.onConfigure();
        const server = new Hocuspocus({ extensions: [writer] });
        for (const name of [exact, "projects/%70/tables/t", "/projects/p/tables/t", "projects/p/tables/%74?other"]) {
            expect(await createDocumentLoader(writer)(name)).to.equal(undefined);
            expect(writer.readJournal("p", name).records).to.deep.equal([]);
            expect(() => writer.append("p", name, entry)).to.throw("permanently purged");
            await assert.rejects(createDocumentStore(writer)(name, stale), /permanently purged/);
        }
        await assert.rejects(server.openDirectConnection("projects/p/tables/%74"), /permanently purged/);
        expect(writer.readJournal("p", sibling)).to.deep.equal(retained);
        const live = (await createDocumentLoader(writer)(sibling))!;
        expect(live.getText().toString()).to.equal("distinct");
        await createDocumentStore(writer)(sibling, live);
        expect(writer.append("p", sibling, { ...entry, submissionId: "fresh" })).to.equal(2);
    });

    it("REQ-001/004 releases the lifetime lock on process exit without manual cleanup", async () => {
        seed("projects/p", "fixture");
        writer.db!.close();
        const exited = spawnSync(process.execPath, ["--input-type=module", "--eval", `
            import { JournalPersistence } from "./src/document-journal.ts";
            const writer = new JournalPersistence(process.argv[1]);
            await writer.onConfigure();
            process.exit(0);
        `, file], { encoding: "utf8" });
        expect(exited.status, exited.stderr).to.equal(0);
        expect(purge(file, "p", "projects/p").status).to.equal(0);
        await writer.onConfigure();
        expect(await createDocumentLoader(writer)("projects/p")).to.equal(undefined);
    });

    it("REQ-001/004 refuses hard links, excludes new writers during maintenance and truncates WAL", async () => {
        const name = "projects/p";
        const marker = "fixture-evidence-93718234";
        writer.db!.pragma("journal_mode = WAL");
        const entry = seed(name, marker);
        writer.db!.close();
        const link = dir + "/hard.db";
        fs.linkSync(file, link);
        expect(purge(link, "p", name).status).to.equal(1);
        await assert.rejects(writer.onConfigure(), /Unsafe SQLite path/);
        fs.unlinkSync(link);
        const maintenance = openDocumentDatabase(file, true);
        try {
            await assert.rejects(writer.onConfigure(), /locked/);
        } finally {
            maintenance.close();
        }
        // Keep the WAL on disk after writer.close() with an idle raw fixture
        // connection. It does not participate in the server lifetime fence.
        const idle = new Database(file);
        try {
            idle.prepare("SELECT count(*) FROM documents").get();
            await writer.onConfigure();
            writer.append("p", name, { ...entry, submissionId: marker + "-tail" });
            writer.db!.close();
            expect(fs.readFileSync(file + "-wal").includes(marker)).to.equal(true);
            expect(fs.readFileSync(file).includes(marker)).to.equal(true);
            expect(purge(file, "p", name).status).to.equal(0);
            expect(fs.statSync(file + "-wal").size).to.equal(0);
        } finally {
            idle.close();
        }
        expect(fs.readFileSync(file).includes(marker)).to.equal(false);
        expect(fs.existsSync(file + "-wal") ? fs.statSync(file + "-wal").size : 0).to.equal(0);
        await writer.onConfigure();
        expect(() => writer.append("p", "/projects/%70?return", entry)).to.throw("permanently purged");
        expect(writer.readJournal("p", name).records).to.deep.equal([]);
        seed("projects/p/tables/t", "independent");
    });
});
