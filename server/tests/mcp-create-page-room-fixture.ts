import { expect } from "chai";
import fs from "fs-extra";
import * as Y from "yjs";
import { type DirectConnection, releaseWithoutStore } from "../src/mcp/live-room.js";
import { createDocumentLoader } from "../src/persistence.js";
import { Project } from "../src/schema/app-schema.js";
import { PROJECT, startMcpTestServer, UID } from "./mcp-create-table-fixture.js";
import { restartFromStorage, stopTestServer } from "./server-create-table-fixture.js";

export async function releasePageRoomPin(pin: DirectConnection) {
    const document = pin.document!;
    pin.instance.debouncer.cancel(`onStoreDocument-${document.name}`);
    releaseWithoutStore(pin);
    // Cancelling the fixture store removes the callback that would unload
    // the last idle document. destroy() waits for that unload on each host.
    await pin.instance.unloadDocument(document);
}

/** Real, separately loaded Hocuspocus Documents; only the room-identity transition is controlled. */
export async function pageRoomFixture() {
    const f = await startMcpTestServer();
    const room = `projects/${PROJECT}`;
    const originalPin = await f.server.hocuspocus.openDirectConnection(room, {});
    const original = originalPin.document!;
    const copy = await restartFromStorage(f.dir, f.acl);
    const replacementPin = await copy.server.hocuspocus.openDirectConnection(room, {});
    const replacement = replacementPin.document!;
    expect(replacement).not.to.equal(original);
    const load = createDocumentLoader(f.server.persistence!);
    const bytes = () =>
        Buffer.from((f.server.persistence!.db!.prepare(
            "SELECT data FROM documents WHERE name = ?",
        ).get(room) as { data: Uint8Array; }).data);
    return {
        f,
        room,
        original,
        replacement,
        bytes,
        async replace(fromStorage = false) {
            if (fromStorage) {
                const stored = await load(room);
                expect(stored).not.to.equal(undefined);
                Y.applyUpdate(replacement, Y.encodeStateAsUpdate(stored!));
                stored!.destroy();
            }
            Project.fromDoc(replacement).addPage("Later room state", UID);
            f.server.hocuspocus.documents.set(room, replacement);
        },
        async stop() {
            // No normal disconnect of an orphan: teardown must not store it.
            f.seams.afterStore = undefined;
            f.server.hocuspocus.documents.set(room, original);
            // Discard pending fixture updates before closing the SQLite handles.
            await Promise.all([releasePageRoomPin(originalPin), releasePageRoomPin(replacementPin)]);
            await f.stop();
            await stopTestServer(copy.server);
            await fs.remove(copy.dir);
        },
    };
}
