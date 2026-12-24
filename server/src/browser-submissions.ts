import { type beforeHandleMessagePayload, IncomingMessage, MessageType } from "@hocuspocus/server";
import { randomUUID } from "node:crypto";
import type { JournalPersistence } from "./document-journal.js";
import { parseRoom } from "./room-validator.js";

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Inspect the wire update before Hocuspocus applies it or acknowledges it. */
export function browserSubmissions<Context>(
    journal: JournalPersistence | undefined,
    authorize: (context: Context, project: string) => Promise<string | undefined>,
) {
    return async ({ context, documentName, connection, update }: beforeHandleMessagePayload<Context>) => {
        const room = parseRoom(documentName);
        if (!room || room.table) return;
        const message = new IncomingMessage(update);
        message.readVarString(); // Hocuspocus already matched the routing address to the room.
        const outerType = message.readVarUint();
        if (outerType !== MessageType.Sync && outerType !== MessageType.SyncReply) return;
        const type = message.readVarUint();
        if (type !== 1 && type !== 2) return;
        const bytes = message.readVarUint8Array();
        const hasIdentity = message.decoder.pos < update.length;
        const id = hasIdentity ? message.readVarString() : randomUUID();
        if (!idPattern.test(id) || message.decoder.pos !== update.length) throw new Error("Invalid submission frame");
        if (connection.readOnly) return;
        const principal = await authorize(context, room.project);
        if (!connection.document.hasConnection(connection) || connection.readOnly) {
            throw new Error("Connection cannot submit changes");
        }
        // The provider uses an empty update to finish the handshake when it
        // has no local state to contribute. This is not a change submission.
        if (bytes.length === 2 && bytes[0] === 0 && bytes[1] === 0) return;
        if (!journal) throw new Error("Submission journal unavailable");
        journal.append(room.project, documentName, {
            submissionId: id,
            update: bytes,
            source: "browser",
            actorId: principal ?? id,
            actorType: principal ? "human" : "system",
            principal: principal ?? null,
        });
        if (hasIdentity) connection.sendStateless(`outliner:submission-accepted:${id}`);
    };
}
