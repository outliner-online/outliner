import Database from "better-sqlite3";
import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as Y from "yjs";
import { JournalProvider } from "../../client/src/lib/yjs/journalProvider.js";
import { LOCAL_USER_ID } from "../src/local-auth.js";
import { change } from "./document-journal-fixture.js";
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

    const records = () =>
        db.prepare("SELECT submissionId, principal, updateBytes FROM document_journal WHERE name = ? ORDER BY sequence")
            .all(room) as Record[];

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(process.cwd(), ".browser-submissions-"));
        server = new ProductionOnPrem(dataDir);
        await server.start();
        cookie = await server.login();
        await server.createProject(cookie);
        db = new Database(path.join(dataDir, "database.sqlite"), { readonly: true });
    });

    afterEach(async () => {
        db?.close();
        await server?.stop();
        if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it("journals the initial and live embedded-page writes under the authenticated account", async () => {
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
        const peerCookie = await server.login();
        const writer = server.connect(room, cookie, { Provider: JournalProvider as never });
        const peer = server.connect(room, peerCookie);
        await Promise.all([waitFor(writer.provider, "synced"), waitFor(peer.provider, "synced")]);
        const doc = writer.doc.getText("page");
        const peerText = () => peer.doc.getText("page").toString();
        const receive = writer.provider.receiveStateless.bind(writer.provider);
        writer.provider.receiveStateless = () => {}; // Drop the application acknowledgment at the receiving boundary.
        const editA = change(writer.doc, () => doc.insert(0, "A"));
        await until(peerText, text => text === "A");
        const [first] = records();
        expect(first?.principal).to.equal(LOCAL_USER_ID);
        expect(first?.updateBytes).to.deep.equal(Buffer.from(editA));

        const disconnected = waitFor(writer.provider, "disconnect");
        writer.provider.disconnect();
        await disconnected;
        const editB = change(writer.doc, () => doc.insert(1, "B"));
        expect(records()).to.deep.equal([first]);
        const acknowledgments: string[] = [];
        writer.provider.receiveStateless = payload => {
            acknowledgments.push(payload);
            receive(payload);
        };
        await writer.provider.connect();
        await until(peerText, text => text === "AB");
        await until(() => acknowledgments, acks => acks.length === 2);
        const [retried, later] = records();
        expect(records()).to.have.length(2);
        expect(retried).to.deep.equal(first);
        expect(later?.submissionId).not.to.equal(first?.submissionId);
        expect(later?.updateBytes).to.deep.equal(Buffer.from(editB));
        expect(acknowledgments).to.deep.equal([
            `outliner:submission-accepted:${first?.submissionId}`,
            `outliner:submission-accepted:${later?.submissionId}`,
        ]);
    });
});
