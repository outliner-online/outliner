import { IncomingMessage, MessageType, OutgoingMessage } from "@hocuspocus/server";
import Database from "better-sqlite3";
import { expect } from "chai";
import { writeVarUint, writeVarUint8Array } from "lib0/encoding";
import fs from "node:fs";
import path from "node:path";
import * as Y from "yjs";
import { JournalProvider } from "../../client/src/lib/yjs/journalProvider.js";
import { LOCAL_USER_ID } from "../src/local-auth.js";
import { change } from "./document-journal-fixture.js";
import { ProductionOnPrem, waitFor } from "./onprem-production-fixture.js";

const room = "projects/project_one";

describe("production WebSocket journal durability and payload boundaries", function() {
    this.timeout(40000);
    let dataDir: string;
    let server: ProductionOnPrem;
    let cookie: string;
    let db: Database.Database;

    const records = () => db.prepare("SELECT principal, updateBytes FROM document_journal ORDER BY sequence").all();

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(process.cwd(), ".browser-boundaries-"));
        server = new ProductionOnPrem(dataDir);
        await server.start();
        cookie = await server.login();
        await server.createProject(cookie);
        db = new Database(path.join(dataDir, "database.sqlite"));
    });

    afterEach(async () => {
        db?.close();
        await server?.stop();
        if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it("retains dependency-blocked initial submissions and journals identical legacy payloads independently", async () => {
        const writer = server.connect(room, cookie);
        const peer = server.connect(room, cookie);
        await Promise.all([waitFor(writer.provider, "synced"), waitFor(peer.provider, "synced")]);
        if (writer.provider.hasUnsyncedChanges) await waitFor(writer.provider, "unsyncedChanges");
        const local = new Y.Doc();
        const text = new Y.Text();
        const parent = change(local, () => local.getMap("pages").set("one", text));
        const content = change(local, () => text.insert(0, "dependent content"));
        const socket = writer.provider.configuration.websocketProvider;
        const accept = async (update: Uint8Array, initial = false) => {
            const ack = new Promise<void>(resolve => {
                const observe = ({ event }: { event: MessageEvent; }) => {
                    const message = new IncomingMessage(event.data);
                    message.readVarString();
                    if (message.readVarUint() !== MessageType.SyncStatus || message.readVarUint() !== 1) return;
                    writer.provider.off("message", observe);
                    resolve();
                };
                writer.provider.on("message", observe);
            });
            const message = new OutgoingMessage(writer.provider.effectiveName).createSyncMessage();
            if (initial) {
                writeVarUint(message.encoder, 1);
                writeVarUint8Array(message.encoder, update);
            } else {
                message.writeUpdate(update);
            }
            socket.send(message.toUint8Array());
            await ack;
        };
        await accept(content, true);
        await accept(content);
        expect(records()).to.deep.equal([
            { principal: LOCAL_USER_ID, updateBytes: Buffer.from(content) },
            { principal: LOCAL_USER_ID, updateBytes: Buffer.from(content) },
        ]);
        expect(peer.doc.getMap("pages").has("one")).to.equal(false);
        const applied = new Promise<void>(resolve => peer.doc.once("update", () => resolve()));
        await accept(parent);
        await applied;
        expect(peer.doc.getMap<Y.Text>("pages").get("one")?.toString()).to.equal("dependent content");
        expect(records()).to.have.length(3);
        local.destroy();
    });

    it("withholds both acknowledgment and peer effects when the journal insert fails", async () => {
        const writer = server.connect(room, cookie, { Provider: JournalProvider as never });
        const peer = server.connect(room, cookie);
        await Promise.all([waitFor(writer.provider, "synced"), waitFor(peer.provider, "synced")]);
        db.exec(`CREATE TRIGGER refuse_journal_insert BEFORE INSERT ON document_journal
            BEGIN SELECT RAISE(ABORT, 'fixture rejects journal insert'); END`);
        const acknowledgments: string[] = [];
        writer.provider.on("stateless", ({ payload }) => acknowledgments.push(payload));
        const close = waitFor(writer.provider, "close");
        writer.doc.getText("page").insert(0, "must never publish");
        await close;
        expect(acknowledgments).to.deep.equal([]);
        expect(records()).to.deep.equal([]);
        expect(peer.doc.getText("page").toString()).to.equal("");
        expect(writer.provider.hasUnsyncedChanges).to.equal(true);
    });

    it("rejects a revoked writer before creating evidence, acknowledging or publishing its change", async () => {
        const peerCookie = await server.login();
        const writer = server.connect(room, cookie, { Provider: JournalProvider as never });
        const peer = server.connect(room, peerCookie);
        await Promise.all([waitFor(writer.provider, "synced"), waitFor(peer.provider, "synced")]);
        const response = await fetch(server.url("/api/local-auth/logout"), { method: "POST", headers: { cookie } });
        expect(response.status).to.equal(204);
        const close = waitFor(writer.provider, "close");
        writer.doc.getText("page").insert(0, "revoked");
        await close;
        expect(records()).to.deep.equal([]);
        expect(peer.doc.getText("page").toString()).to.equal("");
        expect(writer.provider.hasUnsyncedChanges).to.equal(true);
    });

    it("rejects malformed update bytes before creating any evidence", async () => {
        const writer = server.connect(room, cookie);
        await waitFor(writer.provider, "synced");
        const close = waitFor(writer.provider, "close");
        const packet = new OutgoingMessage(writer.provider.effectiveName).createSyncMessage()
            .writeUpdate(Uint8Array.of(0, 0, 255));
        writer.provider.configuration.websocketProvider.send(packet.toUint8Array());
        await close;
        expect(records()).to.deep.equal([]);
    });
});
