import Database from "better-sqlite3";
import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sinon from "sinon";
import * as Y from "yjs";
import { JournalProvider } from "../../client/src/lib/yjs/journalProvider.js";
import { LOCAL_USER_ID } from "../src/local-auth.js";
import { change, holdInsert, observePeer, observeWriter } from "./document-journal-fixture.js";
import { ProductionOnPrem, waitFor } from "./onprem-production-fixture.js";

const room = "projects/project_one";

interface Record {
    submissionId: string;
    principal: string;
    updateBytes: Buffer;
}

async function until<T>(read: () => T, predicate: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 5000;
    for (;;) {
        const value = read();
        if (predicate(value)) return value;
        if (Date.now() >= deadline) throw new Error(`Timed out observing expected state: ${JSON.stringify(value)}`);
        await delay(20);
    }
}

describe("production browser submission journal", function() {
    this.timeout(40000);
    let dataDir: string;
    let server: ProductionOnPrem;
    let cookie: string;
    let db: Database.Database;
    const locks: Database.Database[] = [];

    const records = () =>
        db.prepare("SELECT * FROM document_journal WHERE name = ? ORDER BY sequence")
            .all(room) as Record[];

    async function start(entrypoint?: string) {
        dataDir = fs.mkdtempSync(path.join(process.cwd(), ".browser-submissions-"));
        server = new ProductionOnPrem(dataDir, { entrypoint });
        await server.start();
        cookie = await server.login();
        await server.createProject(cookie);
        db = new Database(path.join(dataDir, "database.sqlite"), { readonly: true });
    }

    afterEach(async () => {
        sinon.restore();
        for (const lock of locks.splice(0)) lock.close();
        db?.close();
        await server?.stop();
        if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it("journals the initial and live embedded-page writes under the authenticated account", async () => {
        await start();
        const doc = new Y.Doc();
        const page = new Y.Text("initial");
        doc.getMap("pages").set("one", page);
        doc.getMap("metadata").set("actorId", "forged-account");
        const writer = server.connect(room, cookie, { Provider: JournalProvider as never, doc });
        const peer = server.connect(room, await server.login());
        const peerText = () => peer.doc.getMap<Y.Text>("pages").get("one")?.toString();
        await until(peerText, text => text === "initial");
        expect(records()).to.have.length(1);
        page.insert(page.length, "-live");
        await until(peerText, text => text === "initial-live");
        const captured = records();
        expect(captured.map(record => record.principal)).to.deep.equal([LOCAL_USER_ID, LOCAL_USER_ID]);

        await server.stop();
        await server.start();
        const afterRestart = server.connect(room, await server.login());
        await waitFor(afterRestart.provider, "synced");
        expect(afterRestart.doc.getMap<Y.Text>("pages").get("one")?.toString()).to.equal("initial-live");
        expect(records()).to.deep.equal(captured);
        writer.doc.destroy();
    });

    it("retries a committed write with the original ID and bytes and accepts later offline edits independently", async () => {
        await start("tests/document-journal-fixture.ts");
        locks.push(holdInsert(dataDir, 1), holdInsert(dataDir, 2));
        const peerCookie = await server.login();
        const writer = server.connect(room, cookie, { Provider: JournalProvider as never });
        const peer = server.connect(room, peerCookie);
        await Promise.all([waitFor(writer.provider, "synced"), waitFor(peer.provider, "synced")]);
        const doc = writer.doc.getText("page");
        const peerPage = peer.doc.getText("page");
        const peerText = () => peerPage.toString();
        const { held, deliveries, effects } = observePeer(peer.provider, peerPage, records);
        const submissions = observeWriter(writer.provider);

        const receive = writer.provider.receiveStateless.bind(writer.provider);
        const dropped: string[] = [];
        writer.provider.receiveStateless = payload => {
            if (!payload.startsWith("held:")) dropped.push(payload);
        };
        const editA = change(writer.doc, () => doc.insert(0, "A"));
        await until(() => held, ids => ids.length === 1);
        const original = { room, bytes: Buffer.from(editA), submissionId: held[0] };
        expect(submissions()).to.deep.equal([original]);
        expect(records()).to.deep.equal([]);
        expect(deliveries).to.deep.equal([]);
        expect(effects).to.deep.equal([]);
        expect(dropped).to.deep.equal([]);
        locks[0].close();
        await until(peerText, text => text === "A");
        await until(() => dropped, acks => acks.length === 1);
        const [first] = records();
        expect(first).to.include({ submissionId: held[0], principal: LOCAL_USER_ID });
        expect(first?.updateBytes).to.deep.equal(Buffer.from(editA));
        expect(dropped).to.deep.equal([`outliner:submission-accepted:${first.submissionId}`]);
        const a = { text: "A", journal: [first] };
        expect(deliveries).to.deep.equal([a]);
        expect(effects).to.deep.equal([a]);

        const disconnected = waitFor(writer.provider, "disconnect");
        writer.provider.disconnect();
        await disconnected;
        const editB = change(writer.doc, () => doc.insert(1, "B"));
        expect(records()).to.deep.equal([first]);
        const acknowledgments: string[] = [];
        writer.provider.receiveStateless = payload => {
            if (!payload.startsWith("held:")) acknowledgments.push(payload);
            receive(payload);
        };
        await writer.provider.connect();
        await until(() => held, ids => ids.length === 2);
        expect(submissions()).to.deep.equal([original, original, {
            room,
            bytes: Buffer.from(editB),
            submissionId: held[1],
        }]);
        expect(records()).to.deep.equal([first]);
        expect(deliveries).to.deep.equal([a]);
        expect(effects).to.deep.equal([a]);
        locks[1].close();
        await until(peerText, text => text === "AB");
        await until(() => acknowledgments, acks => acks.length === 2);
        // Drain earlier broadcasts on the peer's ordered connection.
        peer.provider.forceSync();
        await waitFor(peer.provider, "unsyncedChanges");
        expect(peer.provider.hasUnsyncedChanges).to.equal(false);
        const [retried, later] = records();
        expect(records()).to.have.length(2);
        expect(retried).to.deep.equal(first);
        expect(later).to.include({ submissionId: held[1], principal: LOCAL_USER_ID });
        expect(later?.submissionId).not.to.equal(first?.submissionId);
        expect(later?.updateBytes).to.deep.equal(Buffer.from(editB));
        expect(deliveries).to.deep.equal([a, { text: "B", journal: [first, later] }]);
        expect(effects).to.deep.equal([a, { text: "AB", journal: [first, later] }]);
        expect(acknowledgments).to.deep.equal([
            `outliner:submission-accepted:${first?.submissionId}`,
            `outliner:submission-accepted:${later?.submissionId}`,
        ]);
    });
});
