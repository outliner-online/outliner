import { HocuspocusProvider } from "@hocuspocus/provider";
import { MessageType } from "@hocuspocus/server";
import { expect } from "chai";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import * as Y from "yjs";
import { loadConfig } from "../src/config.js";
import { startServer } from "../src/server.js";
import { waitFor } from "./onprem-production-fixture.js";

describe("cloud demo browser submission evidence", function() {
    this.timeout(20000);

    it("records anonymous writes as unverified and excludes server hydration, presence and refused read-only writes", async () => {
        const dataDir = fs.mkdtempSync(path.join(process.cwd(), ".browser-demo-"));
        const previous = process.env.DISABLE_JOB_SCHEDULER;
        const previousPersistence = process.env.DISABLE_PERSISTENCE;
        process.env.DISABLE_JOB_SCHEDULER = "true";
        delete process.env.DISABLE_PERSISTENCE;
        const room = "projects/demo";
        let started: Awaited<ReturnType<typeof startServer>> | undefined;
        let writer: HocuspocusProvider | undefined;
        let reader: HocuspocusProvider | undefined;
        try {
            started = await startServer(loadConfig({ PORT: "0", LOG_LEVEL: "silent", DATABASE_PATH: dataDir }));
            if (!started.server.listening) await new Promise(resolve => started!.server.once("listening", resolve));
            const address = started.server.address();
            if (!address || typeof address === "string") throw new Error("Missing test WebSocket port");
            const serverDoc = await started.hocuspocus.openDirectConnection(room);
            await serverDoc.transact(doc => doc.getText("page").insert(0, "server state"));
            await serverDoc.disconnect();
            writer = new HocuspocusProvider({
                name: room,
                url: `ws://127.0.0.1:${address.port}/${room}`,
                document: new Y.Doc(),
                token: "1",
                WebSocketPolyfill: WebSocket,
            });
            await waitFor(writer, "synced");
            const records = () => started!.persistence!.readJournal("demo", room).records;
            expect(records()).to.deep.equal([]);
            writer.setAwarenessField("actorId", "forged");
            const authority = started.hocuspocus.documents.get(room)!;
            const awarenessObserved = new Promise<void>(resolve => authority.awareness.once("update", () => resolve()));
            await awarenessObserved;
            expect(records()).to.deep.equal([]);

            const accepted = waitFor(writer, "unsyncedChanges");
            writer.document.getText("page").insert(12, "-demo edit");
            await accepted;
            if (writer.hasUnsyncedChanges) await waitFor(writer, "unsyncedChanges");
            const captured = records();
            expect(captured).to.have.length(1);
            expect(captured[0]).to.include({ principal: null, principalUnknown: true });
            expect(captured[0]?.actorType).not.to.equal("human");

            started.hocuspocus.configuration.extensions.push({
                async onAuthenticate({ token, connectionConfig }) {
                    if (token === "readonly-demo-fixture") connectionConfig.readOnly = true;
                },
            });
            reader = new HocuspocusProvider({
                name: room,
                url: `ws://127.0.0.1:${address.port}/${room}`,
                document: new Y.Doc(),
                token: "readonly-demo-fixture",
                WebSocketPolyfill: WebSocket,
            });
            await waitFor(reader, "synced");
            if (reader.hasUnsyncedChanges) await waitFor(reader, "unsyncedChanges");
            expect(reader.authorizedScope).to.equal("readonly");
            const denied = new Promise<number>(resolve => {
                reader!.on("message", ({ message }) => {
                    message.readVarString();
                    if (message.readVarUint() === MessageType.SyncStatus) resolve(message.readVarUint());
                });
            });
            reader.document.getText("page").insert(0, "refused");
            expect(await denied).to.equal(0);
            expect(authority.getText("page").toString()).to.equal("server state-demo edit");
            expect(records()).to.deep.equal(captured);
        } finally {
            reader?.destroy();
            writer?.destroy();
            await started?.shutdown();
            if (previous === undefined) delete process.env.DISABLE_JOB_SCHEDULER;
            else process.env.DISABLE_JOB_SCHEDULER = previous;
            if (previousPersistence === undefined) delete process.env.DISABLE_PERSISTENCE;
            else process.env.DISABLE_PERSISTENCE = previousPersistence;
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});
