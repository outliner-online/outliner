import { expect } from "chai";
import fs from "fs-extra";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { openDocumentDatabase } from "../src/document-database.js";
import { JournalPersistence } from "../src/document-journal.js";
import { dbFile, startFixture, stopTestServer, tempDir } from "./server-create-table-fixture.js";

const keys = ["ALLOW_TEST_ACCESS", "DISABLE_JOB_SCHEDULER", "DISABLE_PERSISTENCE"] as const;
const environment = () => keys.map(key => process.env[key]);

describe("Table fixture startup ownership", () => {
    let previous: ReturnType<typeof environment>;
    let dir: string;
    let persistence: JournalPersistence;

    beforeEach(async () => {
        previous = environment();
        process.env.ALLOW_TEST_ACCESS = "true";
        delete process.env.DISABLE_JOB_SCHEDULER;
        process.env.DISABLE_PERSISTENCE = "true";
        dir = tempDir();
        persistence = new JournalPersistence(dbFile(dir));
        await persistence.onConfigure();
    });

    afterEach(async () => {
        keys.forEach((key, index) => {
            if (previous[index] === undefined) delete process.env[key];
            else process.env[key] = previous[index];
        });
        persistence.db?.close();
        await fs.remove(dir);
    });

    it("balances a rejected launch before a handle exists", async () => {
        const original = environment();
        const failure = new Error("launch failed");
        await assert.rejects(startFixture(async () => {
            expect(environment()).to.deep.equal(["false", "true", undefined]);
            throw failure;
        }), error => error === failure);
        expect(environment()).to.deep.equal(original);
    });

    it("awaits shutdown on bind failure and releases the SQLite fence", async () => {
        const original = environment();
        const failure = new Error("bind failed");
        const server = createServer();
        let stops = 0;
        await assert.rejects(startFixture(async () => {
            // Exercise Node's error/listening events without opening a socket.
            setImmediate(() => server.emit("error", failure));
            return {
                server,
                persistence,
                shutdown: async () => {
                    await new Promise<void>(resolve => setImmediate(resolve));
                    expect(persistence.db!.open).to.equal(true);
                    expect(() => openDocumentDatabase(dbFile(dir), true).close()).to.throw(/locked/);
                    stops++;
                },
            };
        }), error => error === failure);
        expect(stops).to.equal(1);
        expect(persistence.db!.open).to.equal(false);
        expect(environment()).to.deep.equal(original);
        openDocumentDatabase(dbFile(dir), true).close();
    });

    it("preserves readiness errors and sibling ownership even when shutdown rejects", async () => {
        const original = environment();
        const sibling = await startFixture(async () => {
            const server = createServer();
            setImmediate(() => server.emit("listening"));
            return { server, persistence, shutdown: async () => {} };
        });
        const failed = new JournalPersistence(dbFile(dir) + ".other.sqlite");
        try {
            await failed.onConfigure();
            const failure = new Error("bind failed");
            let stops = 0;
            await assert.rejects(startFixture(async () => {
                const server = createServer();
                setImmediate(() => server.emit("error", failure));
                return {
                    server,
                    persistence: failed,
                    shutdown: async () => {
                        stops++;
                        throw new Error("shutdown failed");
                    },
                };
            }), error => error === failure);
            expect(stops).to.equal(1);
            expect(failed.db!.open).to.equal(true);
            expect(environment()).to.deep.equal(["false", "true", undefined]);
        } finally {
            failed.db?.close();
            await stopTestServer(sibling);
        }
        expect(environment()).to.deep.equal(original);
    });
});
