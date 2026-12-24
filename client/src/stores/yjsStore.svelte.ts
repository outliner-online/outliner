import { getLogger } from "../lib/logger";
import { projectRoomPath } from "../lib/yjs/roomPath";
import {
    getRoomPersistenceError,
    getRoomSyncState,
    onRoomPersistenceErrorChange,
    onRoomSyncStateChange,
} from "../lib/yjs/roomSyncState";
import type { YjsClient } from "../yjs/YjsClient";
import { isProvisionalProject, store as globalStore } from "./store.svelte";

const logger = getLogger("yjsStore");

class YjsStore {
    private _client = $state.raw<YjsClient>();
    private _unsubSyncState: (() => void) | undefined;
    private _unsubWsProvider: (() => void) | undefined;
    private _unsubPersistenceError: (() => void) | undefined;

    get yjsClient(): YjsClient | undefined {
        return this._client;
    }
    set yjsClient(v: YjsClient | undefined) {
        // A new authorized client can own a different document and provider for the same room.
        // The registry owns client disposal. This store only moves its subscriptions.
        if (v === this._client) return;
        // Disable comment thread selection when switching documents and leave it to the default behavior
        try {
            Object.assign(globalStore, { openCommentItemId: null });
        } catch (_e) {
            logger.error(_e);
        }
        this._client = v;
        this.isConnected = !!(v?.isContainerConnected);

        try {
            this._unsubWsProvider?.();
        } catch (_e) {
            logger.error(_e);
        }
        this._unsubWsProvider = undefined;

        try {
            this._unsubSyncState?.();
        } catch (_e) {
            logger.error(_e);
        }
        this._unsubSyncState = undefined;
        try {
            this._unsubPersistenceError?.();
        } catch (_e) {
            logger.error(_e);
        }
        this._unsubPersistenceError = undefined;
        if (v?.containerId) {
            const room = projectRoomPath(v.containerId);
            const initialSyncState = getRoomSyncState(room);
            const initialPersistenceError = getRoomPersistenceError(room);
            this.persistenceError = initialPersistenceError === true;
            this._unsubPersistenceError = onRoomPersistenceErrorChange(room, (state) => {
                this.persistenceError = state === true;
            });
            this.notYetSynced = initialSyncState !== "synced";
            if (
                initialSyncState === "too-large" || initialSyncState === "rate-limited" || initialSyncState === "denied"
                || initialSyncState === "timed-out"
            ) {
                this.syncError = initialSyncState;
            } else {
                this.syncError = null;
            }
            this._unsubSyncState = onRoomSyncStateChange(room, (state) => {
                this.notYetSynced = state !== "synced";
                if (state === "too-large" || state === "rate-limited" || state === "denied" || state === "timed-out") {
                    this.syncError = state;
                } else {
                    this.syncError = null;
                }
            });
        } else {
            this.notYetSynced = false;
            this.syncError = null;
            this.persistenceError = false;
        }

        if (v) {
            const connectedProject = v.getProject();
            // The provisional project created at startup (store.svelte.ts) is about to be replaced
            // by the real synced one. Anything typed into it lives in a different Y.Doc and is
            // discarded here, so at minimum make that loss visible instead of silent.
            const previousProject = globalStore.project;
            const connectedProjectAsAppSchema = connectedProject as unknown as import("../schema/app-schema").Project;
            if (
                previousProject && previousProject !== connectedProjectAsAppSchema
                && isProvisionalProject(previousProject)
            ) {
                const discardedPageCount = previousProject.items?.length ?? 0;
                if (discardedPageCount > 0) {
                    logger.warn(
                        `[yjsStore] Replacing provisional project with ${discardedPageCount} page(s) with the connected project (guid=${connectedProject.ydoc?.guid}). Edits made before the server connection was established are not preserved.`,
                    );
                }
            }

            globalStore.project = connectedProjectAsAppSchema;

            // Attach listeners to update isConnected state reactively
            if (v.wsProvider) {
                const updateConnected = () => {
                    this.isConnected = v.isContainerConnected;
                };
                v.wsProvider.on("status", updateConnected);
                v.wsProvider.on("synced", updateConnected);
                this._unsubWsProvider = () => {
                    v.wsProvider?.off("status", updateConnected);
                    v.wsProvider?.off("synced", updateConnected);
                };
                // Initial check
                updateConnected();
            }
        }
    }

    isConnected = $state(false);
    // True until the current room's initial sync completes, so the UI can indicate that
    // edits may still be applied to a stale/local-only copy of the document.
    notYetSynced = $state(false);
    persistenceError: boolean = false;
    // Set when the server rejects sync with a fatal error
    syncError = $state<"too-large" | "rate-limited" | "denied" | "timed-out" | null>(null);

    syncedProjectIdFor(doc: YjsClient["project"]["ydoc"] | undefined): string | undefined {
        const client = this._client;
        if (!doc || !client || client.isDestroyed || client.project?.ydoc !== doc) return;
        return this.isConnected && !this.notYetSynced && !this.syncError ? client.containerId : undefined;
    }

    get connectionState() {
        return this._client?.getConnectionStateString() ?? "Disconnected";
    }
    get currentProjectId() {
        return this._client?.containerId ?? null;
    }

    reset() {
        this._client = undefined;
        this.isConnected = false;
        this.notYetSynced = false;
        this.syncError = null;
        try {
            this._unsubWsProvider?.();
        } catch (_e) {
            logger.error(_e);
        }
        this._unsubWsProvider = undefined;
        try {
            this._unsubSyncState?.();
        } catch (_e) {
            logger.error(_e);
        }
        this._unsubSyncState = undefined;
        try {
            this._unsubPersistenceError?.();
        } catch (_e) {
            logger.error(_e);
        }
        this._unsubPersistenceError = undefined;
        this.persistenceError = false;
    }

    getIsConnected() {
        return this.isConnected;
    }
    getConnectionState() {
        return this.connectionState;
    }
    getCurrentProjectId() {
        return this.currentProjectId;
    }

    async reconnect() {
        const { reconnectProject } = await import("../lib/yjsService.svelte");
        await reconnectProject();
    }
}

export const yjsStore = $state(new YjsStore());
// The literal MODE comparison lets Rollup drop this assignment from the
// production bundle (see ENV-production-build-leak.test.ts).
if (typeof window !== "undefined" && import.meta.env.MODE !== "production") {
    window.__YJS_STORE__ = yjsStore;
}
