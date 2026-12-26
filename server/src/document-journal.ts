import { SQLite } from "@hocuspocus/extension-sqlite";
import { type fetchPayload, IncomingMessage, type onLoadDocumentPayload, type storePayload } from "@hocuspocus/server";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import { openDocumentDatabase } from "./document-database.js";
import { parseRoom, retirementKey } from "./room-validator.js";

export interface DocumentSubmission {
    submissionId: string;
    update: Uint8Array;
    source: string;
    actorId: string;
    actorType: "human" | "agent" | "system";
    principal: string | null;
    receivedAt?: number;
}

export interface DocumentEvidence extends Omit<DocumentSubmission, "receivedAt"> {
    sequence: number;
    receivedAt: number;
    principalUnknown: boolean;
}

interface StoredEvidence extends Omit<DocumentEvidence, "principalUnknown"> {
    principalUnknown: number;
}

const evidenceColumns = `submissionId, sequence, receivedAt, source, actorId, actorType,
    principal, principalUnknown, updateBytes AS "update"`;

/** Server-only persistence boundary. Callers supply resolved, trusted identity evidence. */
export class JournalPersistence extends SQLite {
    constructor(database: string) {
        super({ database });
        this.configuration.schema += `;
            CREATE TABLE IF NOT EXISTS purged_documents (name TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS retired_room_keys (name TEXT PRIMARY KEY);
            CREATE TRIGGER IF NOT EXISTS prevent_document_recreation BEFORE INSERT ON documents
            WHEN EXISTS (SELECT 1 FROM purged_documents WHERE name = NEW.name)
            BEGIN
                SELECT RAISE(ABORT, 'Document permanently purged');
            END;
            CREATE TABLE IF NOT EXISTS document_journal_boundaries (
                name TEXT PRIMARY KEY REFERENCES documents(name) ON DELETE CASCADE,
                checkpointSequence INTEGER NOT NULL DEFAULT 0,
                baselineVerified INTEGER NOT NULL DEFAULT 0 CHECK (baselineVerified = 0)
            );
            CREATE TABLE IF NOT EXISTS document_journal (
                name TEXT NOT NULL REFERENCES document_journal_boundaries(name) ON DELETE CASCADE,
                submissionId TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                receivedAt INTEGER NOT NULL,
                source TEXT NOT NULL,
                actorId TEXT NOT NULL,
                actorType TEXT NOT NULL CHECK (actorType IN ('human', 'agent', 'system')),
                principal TEXT,
                principalUnknown INTEGER NOT NULL CHECK (principalUnknown = (principal IS NULL)),
                updateBytes BLOB NOT NULL,
                PRIMARY KEY (name, sequence),
                UNIQUE (name, submissionId)
            );
            CREATE TRIGGER IF NOT EXISTS purge_document_journal AFTER DELETE ON documents BEGIN
                DELETE FROM document_journal WHERE name = OLD.name;
                DELETE FROM document_journal_boundaries WHERE name = OLD.name;
            END;
        `;
        this.configuration.fetch = async ({ documentName }: fetchPayload) => this.replay(documentName);
        this.configuration.store = async ({ documentName, state }: storePayload) =>
            this.checkpoint(documentName, state);
    }

    async onConfigure() {
        if (this.db?.open) return;
        const db = openDocumentDatabase(this.configuration.database);
        try {
            db.pragma("foreign_keys = ON");
            db.pragma("secure_delete = ON");
            db.pragma("synchronous = FULL");
            db.exec(this.configuration.schema);
            this.db = db;
        } catch (error) {
            db.close();
            throw error;
        }
    }

    private database(): Database.Database {
        if (!this.db?.open) throw new Error("Persistence database is not open");
        return this.db;
    }

    private checkRoom(projectId: string, documentName: string) {
        if (parseRoom(documentName)?.project !== projectId) throw new Error("Invalid document scope");
    }

    private snapshot(db: Database.Database, name: string): Buffer | undefined {
        return (db.prepare("SELECT data FROM documents WHERE name = ?").get(name) as { data: Buffer; } | undefined)
            ?.data;
    }

    private boundary(db: Database.Database, name: string): number {
        return (db.prepare("SELECT checkpointSequence FROM document_journal_boundaries WHERE name = ?").get(name) as {
            checkpointSequence: number;
        } | undefined)?.checkpointSequence ?? 0;
    }

    private records(db: Database.Database, name: string, after = 0): StoredEvidence[] {
        return db.prepare(
            `SELECT ${evidenceColumns} FROM document_journal WHERE name = ? AND sequence > ? ORDER BY sequence`,
        )
            .all(name, after) as StoredEvidence[];
    }

    private writeSnapshot(db: Database.Database, name: string, data: Uint8Array) {
        db.prepare(
            "INSERT INTO documents (name, data) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET data = excluded.data",
        )
            .run(name, Buffer.from(data));
    }

    private combine(snapshot: Uint8Array, records: StoredEvidence[], incoming?: Uint8Array): Uint8Array {
        const doc = new Y.Doc();
        try {
            Y.applyUpdate(doc, snapshot);
            for (const record of records) Y.applyUpdate(doc, record.update);
            if (incoming) {
                const { decoder } = new IncomingMessage(incoming);
                Y.readUpdate(decoder, doc);
                if (decoder.pos !== incoming.length) throw new Error("Invalid trailing Yjs update data");
            }
            // Yjs includes pending structs and delete sets in this encoding.
            return Y.encodeStateAsUpdate(doc);
        } finally {
            doc.destroy();
        }
    }

    private replay(name: string): Uint8Array | null {
        const db = this.database();
        return db.transaction(() => {
            const snapshot = this.snapshot(db, name);
            if (!snapshot) return null;
            const tail = this.records(db, name, this.boundary(db, name));
            return tail.length ? this.combine(snapshot, tail) : snapshot;
        })();
    }

    /** Expected checkpoint bytes for a caller that confirms its durable write. */
    checkpointState(name: string, state: Uint8Array): Uint8Array {
        const records = this.records(this.database(), name);
        return records.length ? this.combine(state, records) : state;
    }

    private checkpoint(name: string, state: Uint8Array) {
        const db = this.database();
        db.transaction(() => {
            this.assertActive(db, name);
            const records = this.records(db, name);
            // A replacement snapshot can predate an accepted submission. Include
            // every accepted update so that neither integrated nor pending changes
            // are lost when publishing the new cut.
            const snapshot = records.length ? this.combine(state, records) : state;
            this.writeSnapshot(db, name, snapshot);
            if (records.length) {
                db.prepare("UPDATE document_journal_boundaries SET checkpointSequence = ? WHERE name = ?")
                    .run(records[records.length - 1].sequence, name);
            }
        }).immediate();
    }

    append(projectId: string, documentName: string, submission: DocumentSubmission): number {
        this.checkRoom(projectId, documentName);
        const db = this.database();
        return db.transaction(() => {
            this.assertActive(db, documentName);
            const first = db.prepare(
                `SELECT ${evidenceColumns} FROM document_journal WHERE name = ? AND submissionId = ?`,
            )
                .get(documentName, submission.submissionId) as StoredEvidence | undefined;
            const update = Buffer.from(submission.update);
            if (first) {
                if (
                    Buffer.from(first.update).equals(update) && first.actorId === submission.actorId
                    && first.actorType === submission.actorType && first.principal === submission.principal
                    && first.source === submission.source
                    && Boolean(first.principalUnknown) === (submission.principal === null)
                ) {
                    return first.sequence;
                }
                throw new Error("Conflicting submission identity");
            }
            if (
                !submission.submissionId || !submission.actorId || !submission.source
                || (submission.principal !== null && !submission.principal)
            ) throw new Error("Incomplete submission evidence");
            const current = this.snapshot(db, documentName);
            const baseline = current ?? Y.encodeStateAsUpdate(new Y.Doc());
            const sequence =
                (db.prepare("SELECT COALESCE(MAX(sequence), 0) AS last FROM document_journal WHERE name = ?")
                    .get(documentName) as { last: number; }).last + 1;
            const receivedAt = submission.receivedAt ?? Date.now();
            const principalUnknown = Number(submission.principal === null);
            // Validate the update against recoverable state before accepting it.
            this.combine(baseline, this.records(db, documentName, this.boundary(db, documentName)), update);
            if (!current) this.writeSnapshot(db, documentName, baseline);
            db.prepare("INSERT INTO document_journal_boundaries (name) VALUES (?) ON CONFLICT(name) DO NOTHING")
                .run(documentName);
            db.prepare(`INSERT INTO document_journal (name, submissionId, sequence, receivedAt, source, actorId,
                actorType, principal, principalUnknown, updateBytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(documentName, submission.submissionId, sequence, receivedAt, submission.source, submission.actorId,
                    submission.actorType, submission.principal, principalUnknown, update);
            return sequence;
        }).immediate();
    }

    readJournal(projectId: string, documentName: string) {
        this.checkRoom(projectId, documentName);
        const db = this.database();
        return db.transaction(() => ({
            baselineVerified: false as const,
            checkpointSequence: this.boundary(db, documentName),
            records: this.records(db, documentName).map(record => ({
                ...record,
                principalUnknown: Boolean(record.principalUnknown),
            })),
        }))();
    }

    // A missing snapshot normally creates an empty live room, which would
    // accept a returning client's entire offline state during initial sync.
    async onLoadDocument(data: onLoadDocumentPayload) {
        this.assertActive(this.database(), data.documentName);
        await super.onLoadDocument(data);
    }

    private assertActive(db: Database.Database, name: string) {
        const key = retirementKey(name);
        // Other exact rows explicitly retained at purge remain independent.
        if (
            key && db.prepare(`SELECT 1 FROM retired_room_keys WHERE name = ?
            AND NOT EXISTS (SELECT 1 FROM documents WHERE name = ?)`).get(key, name)
        ) {
            throw new Error("Document permanently purged");
        }
    }
}
