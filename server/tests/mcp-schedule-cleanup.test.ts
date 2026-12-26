import { Hocuspocus } from "@hocuspocus/server";
import { expect } from "chai";
import sinon from "sinon";
import * as Y from "yjs";
import { JournalPersistence } from "../src/document-journal.js";
import { McpEffectError } from "../src/mcp/mcp-error.js";
import {
    acknowledgeScheduleStore,
    OutlinerScheduleService,
    scheduleRevision,
    type Stored,
} from "../src/mcp/schedule-service.js";
import { createDocumentLoader } from "../src/persistence.js";
import { withRoom } from "./server-create-table-fixture.js";

describe("Schedule update cleanup", () => {
    const room = "projects/project";
    const rule = (doc: Y.Doc) => doc.getMap<Y.Map<Stored>>("schedules").get("daily")!;
    let persistence: JournalPersistence;
    let host: Hocuspocus;
    let schedules: OutlinerScheduleService;
    let revision: string;
    let allowed: boolean;
    const stored = async () => (await createDocumentLoader(persistence)(room))!;
    const update = (name = "After", expected = revision, dryRun = false) =>
        schedules.update("user", "project", "daily", { name }, expected, dryRun, "rename");

    beforeEach(async () => {
        allowed = true;
        persistence = new JournalPersistence(":memory:");
        await persistence.onConfigure();
        host = new Hocuspocus({
            quiet: true,
            extensions: [persistence],
            async onStoreDocument(data) {
                acknowledgeScheduleStore(data);
            },
        });
        await withRoom(host, room, doc => {
            const table = new Y.Map();
            table.set("sqlName", "tasks");
            doc.getMap("yjsTables").set("tasks", table);
            doc.getMap("schedules").set("daily", new Y.Map<Stored>(Object.entries({
                name: "Before",
                targetTableId: "tasks",
                sql: "INSERT INTO tasks (id) VALUES ('daily') RETURNING *",
                rrule: "FREQ=DAILY",
                dtstart: "2099-01-01T09:00:00",
                timezone: "UTC",
                enabled: false,
            })));
        });
        revision = scheduleRevision("daily", rule(await stored()));
        schedules = new OutlinerScheduleService(host, async () => allowed, undefined, undefined,
            createDocumentLoader(persistence));
    });
    afterEach(() => {
        sinon.restore();
        persistence.db?.close();
    });

    // Only fail the last hook, after the real SQLite store has run.
    function failDisconnect(loseAccess = false) {
        const disconnect = sinon.stub().callsFake(async () => {
            if (loseAccess) allowed = false;
            throw new Error("private cleanup failure");
        });
        host.configuration.extensions.push({ onDisconnect: disconnect });
        return disconnect;
    }

    function observeChange(callback: (target: Y.Map<Stored>) => void) {
        host.configuration.extensions.push({
            async afterLoadDocument({ document }) {
                const target = rule(document);
                target.observe(() => {
                    if (target.get("name") === "After") callback(target);
                });
            },
        });
    }

    for (const failure of ["none", "disconnect", "observer"]) {
        it(`retains the confirmed result without rewriting on replay (failure: ${failure})`, async () => {
            const load = sinon.spy(createDocumentLoader(persistence));
            schedules = new OutlinerScheduleService(host, async () => allowed, undefined, undefined, load);
            const disconnect = failure === "disconnect" ? failDisconnect() : undefined;
            let writes = 0;
            observeChange(() => {
                writes++;
                if (failure === "observer") throw new Error("private observer failure");
            });
            const result = await update();
            const after = await stored();
            expect(rule(after).get("name")).to.equal("After");
            expect(result).to.include({
                applied: true,
                replayed: false,
                priorRevision: revision,
                revision: scheduleRevision("daily", rule(after)),
            });
            expect(await update()).to.deep.equal({ ...result, applied: false, replayed: true });
            expect(writes).to.equal(1);
            expect(load.callCount).to.equal(0);
            if (disconnect) expect(disconnect.callCount).to.equal(1);
            expect(Y.encodeStateAsUpdate(await stored())).to.deep.equal(Y.encodeStateAsUpdate(after));
        });
    }

    // Keep the real SQLite write but lose its acknowledgement.
    function loseAcknowledgement() {
        const store = persistence.configuration.store;
        sinon.stub(persistence.configuration, "store").callsFake(store).onFirstCall().callsFake(async payload => {
            await store(payload);
            throw new Error("checkpoint acknowledgement lost");
        });
    }

    const laterEdits = ["scheduler", "writer"].flatMap(later =>
        [true, false].map(acknowledged => ({ later, acknowledged }))
    );
    for (const { later, acknowledged } of laterEdits) {
        it(`checks original write evidence after a later ${later} commit (acknowledged: ${acknowledged})`, async () => {
            if (!acknowledged) loseAcknowledgement();
            let firstRevision: string | undefined;
            host.configuration.extensions.push({
                async onDisconnect() {
                    if (firstRevision) return;
                    const first = rule(await stored());
                    expect(first.get("name")).to.equal("After");
                    firstRevision = scheduleRevision("daily", first);
                    if (later === "writer") {
                        await schedules.update("other", "project", "daily", { name: "Later" }, firstRevision);
                        throw new Error("cleanup after later commit");
                    }
                    await withRoom(host, room, doc => {
                        rule(doc).set("lastRunAt", "2026-12-01T10:00:00Z");
                    });
                },
            });
            const result = await update().catch(error => error);
            const latest = await stored();
            expect(firstRevision).to.be.a("string");
            expect(rule(latest).get("name")).to.equal(later === "writer" ? "Later" : "After");
            expect(scheduleRevision("daily", rule(latest))).not.to.equal(firstRevision);
            if (!acknowledged && later === "writer") {
                // Neither the checkpoint nor the retained items can prove the original assignment.
                const retry = await update().catch(error => error);
                for (const [index, error] of [result, retry].entries()) {
                    expect(error).to.be.instanceOf(McpEffectError).and.include({ code: "internal_failure" });
                    expect(error.effect).to.deep.equal({ applied: null, replayed: index === 1 });
                }
            } else {
                expect(result).to.include({ applied: true, replayed: false, revision: firstRevision });
                expect(await update()).to.deep.equal({ ...result, applied: false, replayed: true });
            }
            expect(Y.encodeStateAsUpdate(await stored())).to.deep.equal(Y.encodeStateAsUpdate(latest));
        });
    }

    for (const replacement of ["Intervening edit", "After"]) {
        it(`does not confirm an item replaced before storage, even with an advanced clock (value: ${replacement})`, async () => {
            let changed = false;
            observeChange(target => {
                if (changed) return;
                changed = true;
                target.set("name", replacement);
            });
            const change = () =>
                schedules.update("user", "project", "daily", { catchUp: true, name: "After" }, revision, false,
                    "rename");
            for (const replayed of [false, true]) {
                const error = await change().catch(error => error);
                expect(error).to.be.instanceOf(McpEffectError).and.include({ code: "internal_failure" });
                expect(error.effect).to.deep.equal({ applied: null, replayed });
            }
            const saved = rule(await stored());
            expect(saved.get("name")).to.equal(replacement);
            expect(saved.get("catchUp")).to.equal(true);
        });
    }

    it("withholds the result from a caller losing access without discarding the confirmed effect", async () => {
        const failed = failDisconnect(true);
        for (const replayed of [false, true]) {
            const error = await update().catch(error => error);
            expect(error).to.be.instanceOf(McpEffectError).and.include({ code: "forbidden" });
            expect(error.debug).to.deep.equal({});
            expect(error.effect).to.include({ applied: !replayed, replayed });
        }
        allowed = true;
        expect(await update()).to.include({ applied: false, replayed: true });
        expect(failed.callCount).to.equal(1);
    });

    it("retains an unknown outcome when the store fails even if the stored value matches", async () => {
        const before = Y.encodeStateVector(await stored());
        const store = sinon.stub(persistence.configuration, "store").rejects(new Error("storage unavailable"));
        for (const replayed of [false, true]) {
            const error = await update("Before").catch(error => error);
            expect(error).to.be.instanceOf(McpEffectError).and.include({ code: "internal_failure" });
            expect(error.effect).to.deep.equal({ applied: null, replayed });
            expect(error.debug).to.deep.equal({ applied: null, replayed, reason: "persistence_unconfirmed" });
        }
        expect(store.callCount).to.equal(1);
        expect(Y.encodeStateVector(await stored())).to.deep.equal(before);
        expect(Y.encodeStateVectorFromUpdate(store.firstCall.args[0].state)).not.to.deep.equal(before);
    });

    it("does not turn failed cleanup and unavailable storage evidence into success or a fresh attempt", async () => {
        const failed = failDisconnect();
        loseAcknowledgement();
        const load = sinon.stub().rejects(new Error("storage read unavailable"));
        schedules = new OutlinerScheduleService(host, async () => allowed, undefined, undefined, load);
        for (const replayed of [false, true]) {
            const error = await update().catch(error => error);
            expect(error).to.be.instanceOf(McpEffectError).and.include({ code: "internal_failure" });
            expect(error.effect).to.deep.equal({ applied: null, replayed });
        }
        expect(failed.callCount).to.equal(1);
        expect(load.callCount).to.equal(1);
        expect(rule(await stored()).get("name")).to.equal("After");
    });

    for (const dryRun of [false, true]) {
        it(`leaves a pre-effect cleanup failure retryable (dryRun=${dryRun})`, async () => {
            const failure = failDisconnect();
            const failed = await update("After", dryRun ? revision : "stale", dryRun).catch(error => error);
            expect(failed).to.be.instanceOf(Error).and.not.instanceOf(McpEffectError);
            expect(failure.callCount).to.equal(1);
            expect(rule(await stored()).get("name")).to.equal("Before");
            failure.resolves();
            expect(await update()).to.include({ applied: true, replayed: false });
        });
    }
});
