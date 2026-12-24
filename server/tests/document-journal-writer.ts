import { parentPort, workerData } from "node:worker_threads";
import { type DocumentSubmission, JournalPersistence } from "../src/document-journal.js";
import { project, room } from "./document-journal-fixture.js";

const { file, entries } = workerData as { file: string; entries: DocumentSubmission[]; };
const persistence = new JournalPersistence(file);
await persistence.onConfigure();
const append = (entry: DocumentSubmission) => persistence.append(project, room, entry);

// Prove this connection contends for the same writer lock before racing.
persistence.db!.pragma("busy_timeout = 0");
try {
    append(entries[0]);
    throw new Error("Expected a competing writer");
} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "SQLITE_BUSY") throw error;
}
persistence.db!.pragma("busy_timeout = 5000");
parentPort!.once("message", () => {
    const sequences = entries.map(entry => {
        try {
            return append(entry);
        } catch (error) {
            if (error instanceof Error && error.message === "Conflicting submission identity") return "conflict";
            throw error;
        }
    });
    persistence.db!.close();
    parentPort!.postMessage(sequences);
});
parentPort!.postMessage("blocked");
