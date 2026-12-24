import { beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { clearRoomSyncStates, setRoomSyncState } from "../../../lib/yjs/roomSyncState";
import { Project } from "../../../schema/app-schema";
import { store } from "../../../stores/store.svelte";
import { yjsStore } from "../../../stores/yjsStore.svelte";
import { YjsClient } from "../../../yjs/YjsClient";

// The projectId used below maps to this room via projectRoomPath (see roomPath.ts).
const PROJECT_ID = "notify-test-project";
const ROOM = "projects/notify-test-project";

function makeFakeYjsClient(projectId: string) {
    const project = Project.fromDoc(new Y.Doc({ guid: projectId }));
    return {
        clientId: `client-${projectId}`,
        containerId: projectId,
        isContainerConnected: true,
        wsProvider: undefined,
        getProject: () => project,
    } as unknown as import("../../../yjs/YjsClient").YjsClient;
}

describe("yjsStore.notYetSynced", () => {
    beforeEach(() => {
        clearRoomSyncStates();
        yjsStore.reset();
    });

    it("reflects the room's sync state once a client is attached", () => {
        setRoomSyncState(ROOM, "pending");
        yjsStore.yjsClient = makeFakeYjsClient(PROJECT_ID);
        expect(yjsStore.notYetSynced).toBe(true);

        setRoomSyncState(ROOM, "synced");
        expect(yjsStore.notYetSynced).toBe(false);

        setRoomSyncState(ROOM, "timed-out");
        expect(yjsStore.notYetSynced).toBe(true);
        expect(yjsStore.syncError).toBe("timed-out");

        setRoomSyncState(ROOM, "denied");
        expect(yjsStore.notYetSynced).toBe(true);
        expect(yjsStore.syncError).toBe("denied");
    });

    it("stops listening to the previous room's sync state after reset", () => {
        yjsStore.yjsClient = makeFakeYjsClient(PROJECT_ID);
        yjsStore.reset();

        setRoomSyncState(ROOM, "timed-out");
        expect(yjsStore.notYetSynced).toBe(false);
    });

    it("swaps in the connected project even when the outgoing project already holds pages", () => {
        expect(store.project).toBeDefined();
        store.project?.addPage("Draft made before connecting", "tester");

        const client = makeFakeYjsClient(PROJECT_ID);
        yjsStore.yjsClient = client;

        expect(store.project).toBe(client.getProject());
    });

    it("binds a revisited room to the new client even when the document GUID is unchanged", () => {
        const connect = (projectId: string, clientId: string) => {
            const doc = new Y.Doc({ guid: projectId });
            return new YjsClient({ projectId, clientId, doc, project: Project.fromDoc(doc) });
        };
        const first = connect(PROJECT_ID, "first");
        const revisit = connect(PROJECT_ID, "second");
        const other = connect("other-project", "third");
        const previous = store.project;
        try {
            setRoomSyncState(ROOM, "synced");
            yjsStore.yjsClient = first;
            expect(yjsStore.syncedProjectIdFor(first.project.ydoc)).toBe(PROJECT_ID);
            store.openCommentItemId = "selected";
            yjsStore.yjsClient = first;
            expect(store.openCommentItemId).toBe("selected");

            yjsStore.yjsClient = revisit;
            expect(yjsStore.yjsClient).toBe(revisit);
            expect(store.project).toBe(revisit.project);
            expect(store.openCommentItemId).toBeNull();
            expect(first.isDestroyed).toBe(false);
            expect(yjsStore.syncedProjectIdFor(first.project.ydoc)).toBeUndefined();
            expect(yjsStore.syncedProjectIdFor(other.project.ydoc)).toBeUndefined();
            expect(yjsStore.syncedProjectIdFor(revisit.project.ydoc)).toBe(PROJECT_ID);
            setRoomSyncState(ROOM, "denied");
            expect(yjsStore.syncedProjectIdFor(revisit.project.ydoc)).toBeUndefined();

            setRoomSyncState("projects/other-project", "synced");
            yjsStore.yjsClient = other;
            setRoomSyncState(ROOM, "timed-out");
            expect(yjsStore.syncedProjectIdFor(revisit.project.ydoc)).toBeUndefined();
            expect(yjsStore.syncedProjectIdFor(other.project.ydoc)).toBe("other-project");
        } finally {
            yjsStore.reset();
            store.project = previous;
            clearRoomSyncStates();
            for (const client of [first, revisit, other]) client.project.ydoc.destroy();
        }
    });
});
