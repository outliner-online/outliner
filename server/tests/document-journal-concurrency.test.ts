import { expect } from "chai";
import fs from "fs-extra";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import * as Y from "yjs";
import { JournalPersistence } from "../src/document-journal.js";
import { createDocumentLoader } from "../src/persistence.js";
import { project, room, submission } from "./document-journal-fixture.js";
import { dbFile, tempDir } from "./server-create-table-fixture.js";

describe("Independent journal writers (#6238)", function() {
    this.timeout(30000);
    it("REQ-001/002/003/004 serializes competing commits and recovers exactly the acknowledged order", async () => {
        const dir = tempDir();
        const file = dbFile(dir);
        const db = new JournalPersistence(file);
        const workers: Worker[] = [];
        try {
            await db.onConfigure();
            const common = new Y.Doc();
            common.getMap("values").set("common", true);
            const shared = Y.encodeStateAsUpdate(common);
            const batches = ["a", "b"].map((key, i) => {
                const doc = new Y.Doc();
                doc.getMap("values").set(key, i);
                const update = Y.encodeStateAsUpdate(doc);
                return [
                    submission("shared", shared, { receivedAt: 100 + i }),
                    submission("contested", shared, { actorId: key, receivedAt: 150 + i }),
                    submission(key, update, { actorId: key, receivedAt: 200 + i }),
                    submission(key + "-again", update, { actorId: key, receivedAt: 300 + i }),
                ];
            });
            db.db!.exec("BEGIN IMMEDIATE");
            const ready = batches.map(entries => {
                const worker = new Worker(new URL("./document-journal-writer.ts", import.meta.url), {
                    workerData: { file, entries },
                });
                workers.push(worker);
                return once(worker, "message");
            });
            expect(await Promise.all(ready)).to.deep.equal([["blocked"], ["blocked"]]);
            expect(db.readJournal(project, room).records).to.deep.equal([]);
            db.db!.exec("ROLLBACK");
            db.db!.close();
            const results = workers.map(worker => once(worker, "message"));
            workers.forEach(worker => worker.postMessage("start"));
            const commits = (await Promise.all(results)).flatMap(([sequences], i) =>
                batches[i].map((entry, j) => ({
                    ...entry,
                    update: Buffer.from(entry.update),
                    sequence: sequences[j],
                    principalUnknown: false,
                }))
            );
            expect(commits.filter(c => c.submissionId === "shared").map(c => c.sequence)).to.deep.equal([1, 1]);
            const rejected = commits.filter(c => c.sequence === "conflict");
            expect(rejected.map(c => c.submissionId)).to.deep.equal(["contested"]);
            const accepted = commits.filter(c => typeof c.sequence === "number" && c.sequence !== 1);
            await db.onConfigure();
            const journal = db.readJournal(project, room);
            expect(journal.checkpointSequence).to.equal(0);
            expect(journal.records.map(r => r.sequence)).to.deep.equal([1, 2, 3, 4, 5, 6]);
            expect(commits.filter(c => c.submissionId === "shared")).to.deep.include(journal.records[0]);
            expect(journal.records.slice(1)).to.deep.equal(
                accepted.sort((a, b) => a.sequence - b.sequence),
            );
            expect((await createDocumentLoader(db)(room))!.getMap("values").toJSON()).to.deep.equal({
                common: true,
                a: 0,
                b: 1,
            });
        } finally {
            await Promise.all(workers.map(worker => worker.terminate()));
            db.db?.close();
            await fs.remove(dir);
        }
    });
});
