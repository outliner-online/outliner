#!/usr/bin/env node
import { openDocumentDatabase } from "../document-database.js";
import { parseRoom, retirementKey } from "../room-validator.js";

class PurgeError extends Error {}

// Offline maintenance only. Authority is OS write access to this existing
// journal database. Never dispatch this command from a client or ACL event.
function purgeDocument(args: string[]) {
    const [file, project, name, confirmation, choice] = args;
    const key = name && retirementKey(name);
    if (
        !key || parseRoom(name)?.project !== project || confirmation !== "--permanently-purge"
        || (args.length !== 4 && !(args.length === 5 && choice === "--preserve-other-spellings"))
    ) {
        throw new Error("Invalid purge request");
    }

    const db = openDocumentDatabase(file, true);
    try {
        db.pragma("foreign_keys = ON");
        db.pragma("secure_delete = ON");
        db.pragma("synchronous = FULL");
        const wal = db.pragma("journal_mode", { simple: true }) === "wal";
        const truncate = () => {
            if (wal && db.pragma("wal_checkpoint(TRUNCATE)", { simple: true }) !== 0) {
                throw new Error("WAL checkpoint busy");
            }
        };
        truncate();
        db.transaction(() => {
            if (!choice) {
                const others = db.prepare<[string], string>("SELECT name FROM documents WHERE name <> ?").pluck();
                for (const other of others.iterate(name)) {
                    if (retirementKey(other) === key) {
                        throw new PurgeError(
                            "Other spellings exist. Verify the target before using --preserve-other-spellings.",
                        );
                    }
                }
            }
            db.prepare("INSERT INTO retired_room_keys (name) VALUES (?) ON CONFLICT DO NOTHING").run(key);
            db.prepare("INSERT INTO purged_documents (name) VALUES (?)").run(name);
            const result = db.prepare("DELETE FROM documents WHERE name = ?").run(name);
            if (
                result.changes !== 1 || db.prepare("SELECT 1 FROM documents WHERE name = ?").get(name)
                || db.prepare("SELECT 1 FROM document_journal_boundaries WHERE name = ?").get(name)
                || db.prepare("SELECT 1 FROM document_journal WHERE name = ?").get(name)
            ) {
                throw new Error("Source deletion could not be confirmed");
            }
        }).exclusive();
        try {
            truncate();
        } catch {
            throw new PurgeError("Deletion committed. Keep offline until WAL truncation is confirmed.");
        }
    } finally {
        db.close();
    }
}

try {
    purgeDocument(process.argv.slice(2));
} catch (error) {
    console.error(error instanceof PurgeError
        ? error.message
        : "Document purge failed. Check exclusive access, database, project, exact room and confirmation.");
    process.exitCode = 1;
}
