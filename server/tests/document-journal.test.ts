import { HocuspocusProvider } from "@hocuspocus/provider";
import { expect } from "chai";
import fs from "fs-extra";
import * as Y from "yjs";
import type { DocumentSubmission } from "../src/document-journal.js";
import { createDocumentLoader, createDocumentStore } from "../src/persistence.js";
import {
    AclStore,
    startTestServer,
    stopTestServer,
    tempDir,
    type TestServer,
    waitFor,
} from "./server-create-table-fixture.js";

const project = "journal-project";
const room = `projects/${project}`;
const otherRoom = "projects/other-project";

function submission(
    submissionId: string,
    update: Uint8Array,
    overrides: Partial<DocumentSubmission> = {},
): DocumentSubmission {
    return {
        submissionId,
        update,
        actorId: "human-1",
        actorType: "human",
        principal: "uid-1",
        source: "trusted-writer",
        ...overrides,
    };
}

function change(doc: Y.Doc, mutate: () => void): Uint8Array {
    let update: Uint8Array | undefined;
    doc.once("update", (bytes: Uint8Array) => {
        update = bytes;
    });
    mutate();
    if (!update) throw new Error("Expected update");
    return update;
}

describe("Production document journal (#6238)", function() {
    this.timeout(30000);
    let dir: string;
    let server: TestServer | undefined;
    const open = async () => {
        server = await startTestServer(dir, new AclStore());
        return server.persistence!;
    };
    const reopen = async () => {
        await stopTestServer(server);
        server = undefined;
        return open();
    };
    beforeEach(() => {
        dir = tempDir();
    });
    afterEach(async () => {
        await stopTestServer(server);
        server = undefined;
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
        const sequences = await Promise.all(
            entries.map(entry => Promise.resolve().then(() => persistence.append(project, room, entry))),
        );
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
        persistence.purgeDocument(project, room);
        persistence = await reopen();
        expect(await createDocumentLoader(persistence)(room)).to.equal(undefined);
        expect(persistence.readJournal(project, room).records).to.deep.equal([]);
        expect(persistence.readJournal("other-project", otherRoom).records).to.have.length(1);
    });

    it("REQ-003/004 recovers dependency-blocked submissions and rolls back interrupted checkpoint publication", async () => {
        let persistence = await open();
        const doc = new Y.Doc();
        const prerequisite = change(doc, () => doc.getText("body").insert(0, "a"));
        const dependent = change(doc, () => doc.getText("body").insert(1, "b"));
        const blocked = submission("dependent", dependent, { actorType: "agent", actorId: "agent", receivedAt: 123 });
        persistence.append(project, room, blocked);
        const loaded = (await createDocumentLoader(persistence)(room))!;
        const rawSnapshot = () =>
            (persistence.db!.prepare("SELECT data FROM documents WHERE name = ?").get(room) as { data: Buffer; }).data;
        const oldSnapshot = rawSnapshot();
        expect(loaded.getText("body").toString()).to.equal("");
        // A real SQLite trigger aborts publication after the snapshot write.
        persistence.db!.exec(
            `CREATE TRIGGER interrupt_cut BEFORE UPDATE ON document_journal_boundaries BEGIN SELECT RAISE(ABORT, 'interrupted'); END`,
        );
        let failed = false;
        try {
            await createDocumentStore(persistence)(room, loaded);
        } catch {
            failed = true;
        }
        expect(failed).to.equal(true);
        persistence = await reopen();
        expect(persistence.readJournal(project, room).checkpointSequence).to.equal(0);
        expect(rawSnapshot()).to.deep.equal(oldSnapshot);
        expect(persistence.readJournal(project, room).records).to.deep.equal([{
            ...blocked,
            update: Buffer.from(dependent),
            sequence: 1,
            principalUnknown: false,
        }]);
        persistence.db!.exec("DROP TRIGGER interrupt_cut");
        await createDocumentStore(persistence)(room, (await createDocumentLoader(persistence)(room))!);
        persistence = await reopen();
        expect(persistence.readJournal(project, room).checkpointSequence).to.equal(1);
        expect((await createDocumentLoader(persistence)(room))!.getText("body").toString()).to.equal("");
        persistence.db!.exec(
            `CREATE TRIGGER interrupt_append BEFORE INSERT ON document_journal BEGIN SELECT RAISE(ABORT, 'interrupted'); END`,
        );
        expect(() => persistence.append(project, room, submission("prerequisite", prerequisite))).to.throw(
            "interrupted",
        );
        expect(persistence.readJournal(project, room).records).to.have.length(1);
        persistence.db!.exec("DROP TRIGGER interrupt_append");
        expect(persistence.append(project, room, submission("prerequisite", prerequisite))).to.equal(2);
        persistence = await reopen();
        expect((await createDocumentLoader(persistence)(room))!.getText("body").toString()).to.equal(
            doc.getText("body").toString(),
        );
        expect(persistence.readJournal(project, room).records.map(record => record.submissionId)).to.deep.equal([
            "dependent",
            "prerequisite",
        ]);
    });

    it("REQ-004 keeps journal evidence outside public Yjs reads and writes and denies private room access", async () => {
        const persistence = await open();
        const publicRoom = "projects/demo/tables/journal-test";
        const doc = new Y.Doc();
        const update = change(doc, () => doc.getMap("content").set("value", "public"));
        const entry = submission("private-submission-id", update, { actorId: "private-actor" });
        persistence.append("demo", publicRoom, entry);
        persistence.append(project, room, entry);
        const before = persistence.readJournal("demo", publicRoom);
        const http = server!.server;
        if (!http.listening) await new Promise<void>(resolve => http.once("listening", resolve));
        const port = (http.address() as { port: number; }).port;
        const connect = (name: string, document: Y.Doc) => new HocuspocusProvider({
            url: `ws://127.0.0.1:${port}/${name}?token=1`,
            name,
            token: "1",
            document,
        });
        const client = new Y.Doc();
        const publicProvider = connect(publicRoom, client);
        const deniedClient = new Y.Doc();
        deniedClient.getMap("document_journal").set("submissionId", "private-forgery");
        const deniedProvider = connect(room, deniedClient);
        try {
            await Promise.all([
                new Promise<void>((resolve, reject) => {
                    publicProvider.on("synced", resolve);
                    publicProvider.on("authenticationFailed", reject);
                }),
                new Promise<void>((resolve, reject) => {
                    deniedProvider.on("authenticationFailed", resolve);
                    deniedProvider.on("disconnect", resolve);
                    deniedProvider.on("authenticated", () => reject(new Error("Private room authenticated")));
                }),
            ]);
            expect(client.getMap("content").toJSON()).to.deep.equal({ value: "public" });
            expect([...client.share.keys()]).to.deep.equal(["content"]);
            expect(deniedClient.getMap("content").size).to.equal(0);
            client.getMap("document_journal").set("submissionId", "forged");
            await waitFor(() =>
                server!.hocuspocus.documents.get(publicRoom)?.getMap("document_journal").get("submissionId")
                === "forged"
            );
            expect(persistence.readJournal("demo", publicRoom)).to.deep.equal(before);
            expect(persistence.readJournal(project, room).records).to.have.length(1);
            expect((await createDocumentLoader(persistence)(room))!.getMap("document_journal").size).to.equal(0);
        } finally {
            publicProvider.destroy();
            deniedProvider.destroy();
        }
        const restarted = await reopen();
        expect(restarted.readJournal("demo", publicRoom).records).to.deep.equal(before.records);
        expect(restarted.readJournal(project, room).records).to.have.length(1);
    });
});
