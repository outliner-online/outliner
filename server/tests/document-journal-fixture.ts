import type { HocuspocusProvider, onMessageParameters, onStatelessParameters } from "@hocuspocus/provider";
import { type Document, IncomingMessage, MessageType } from "@hocuspocus/server";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sinon from "sinon";
import { messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import type { DocumentSubmission } from "../src/document-journal.js";
export const project = "journal-project";
export const room = `projects/${project}`;

export function submission(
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

export function change(doc: Y.Doc, mutate: () => void): Uint8Array {
    let update: Uint8Array | undefined;
    doc.once("update", (bytes: Uint8Array) => {
        update = bytes;
    });
    mutate();
    if (!update) throw new Error("Expected update");
    return update;
}

export function purge(file: string, scope: string, target: string, ...options: string[]) {
    return spawnSync(process.execPath, [
        "src/scripts/purge-document.ts",
        file,
        scope,
        target,
        "--permanently-purge",
        ...options,
    ], { encoding: "utf8" });
}

// SQLite appends synchronously in the server child. A separate file per insert
// lets the parent hold each transaction independently without locking journal reads.
export function holdInsert(directory: string, sequence: number) {
    const lock = new Database(join(directory, `insert-${sequence}.sqlite`));
    lock.exec("BEGIN IMMEDIATE");
    return lock;
}

export function gateInserts(db: Database.Database, documents: Map<string, Document>, directory: string) {
    db.function("before_insert", (name: string, sequence: number, id: string) => {
        const document = documents.get(name)!;
        // Drain any premature publication, including Hocuspocus's batched updates.
        // The peer must see this marker on the same socket before releasing the lock.
        document.flush().broadcastStateless(`held:${id}`);
        const lock = new Database(join(directory, `insert-${sequence}.sqlite`), {
            timeout: 10000,
            fileMustExist: true,
        });
        try {
            lock.exec("BEGIN IMMEDIATE");
        } finally {
            lock.close();
        }
    });
    db.exec(`CREATE TEMP TRIGGER hold_insert BEFORE INSERT ON document_journal
        BEGIN SELECT before_insert(NEW.name, NEW.sequence, NEW.submissionId); END`);
}

// Observe the real provider's send calls across socket replacement. The
// submission IDs used for comparison must come from the writer independently
// of both the journal and the server's acknowledgment.
export function observeWriter(provider: HocuspocusProvider) {
    const sent = sinon.spy(provider.configuration.websocketProvider, "send");
    return () => sent.getCalls().flatMap(({ args: [frame] }) => {
        if (frame.length <= 1) return [];
        const message = new IncomingMessage(frame);
        const room = message.readVarString();
        if (message.readVarUint() !== MessageType.Sync || message.readVarUint() !== messageYjsUpdate) return [];
        const bytes = Buffer.from(message.readVarUint8Array());
        return [{ room, bytes, submissionId: message.readVarString() }];
    });
}

export function observePeer<T>(provider: HocuspocusProvider, page: Y.Text, records: () => T[]) {
    const held: string[] = [];
    const deliveries: { text: string; journal: T[]; }[] = [];
    const effects: typeof deliveries = [];
    provider.on("stateless", ({ payload }: onStatelessParameters) => {
        if (payload.startsWith("held:")) held.push(payload.slice(5));
    });
    // Snapshot the independent SQLite reader on receipt, before Yjs can
    // de-duplicate a replay, and again synchronously at each visible change.
    provider.on("message", ({ event }: onMessageParameters) => {
        const message = new IncomingMessage(event.data);
        message.readVarString();
        if (message.readVarUint() !== MessageType.Sync) return;
        const type = message.readVarUint();
        if (type !== messageYjsUpdate && type !== messageYjsSyncStep2) return;
        const { structs } = Y.decodeUpdate(message.readVarUint8Array());
        const text = structs.flatMap(item => item instanceof Y.Item ? item.content.getContent() : []).join("");
        if (text) deliveries.push({ text, journal: records() });
    });
    page.observe(() => effects.push({ text: page.toString(), journal: records() }));
    return { held, deliveries, effects };
}

// Dedicated child entry for the gated case. Run the production server and install
// the TEMP trigger only on this instance's real journal connection.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const { loadConfig } = await import("../src/config.js");
    const { startOnPremServer } = await import("../src/onprem-server.js");
    const config = loadConfig();
    const running = await startOnPremServer(config);
    gateInserts(running.persistence.db!, running.hocuspocus.documents, config.OUTLINER_DATA_DIR!);
    process.on("SIGTERM", async () => {
        await running.shutdown();
        process.exit(0);
    });
    const address = running.server.address();
    if (!address || typeof address === "string") throw new Error("Missing test WebSocket port");
    process.send!({ type: "outliner-listening", port: address.port });
}
