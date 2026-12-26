import { sessionRevocationKey } from "../../../auth/accountScope";
import "fake-indexeddb/auto";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterEach, expect, it, vi } from "vitest";
import * as sync from "y-protocols/sync";
import * as Y from "yjs";
import { connectProjectDoc, createMinimalProjectConnection } from "../../../lib/yjs/connection";
import { createPersistence } from "../../../lib/yjsPersistence";

// Use the real provider instead of integration/setup.ts's automatic room mirror.
vi.unmock("@hocuspocus/provider");
// Only the auth store and offline transport are fixtures. No Firebase or server ACL claims here.
const account = vi.hoisted(() => ({
    id: "alice" as string | undefined,
    listeners: new Set<() => void>(),
    change(id?: string) {
        this.id = id;
        for (const fn of [...this.listeners]) fn();
    },
}));
vi.mock("../../../auth/UserManager", () => ({
    userManager: {
        getCurrentUser: () => account.id ? { id: account.id } : null,
        auth: {
            authStateReady: async () => {},
            get currentUser() {
                const uid = account.id;
                return uid ? { uid, getIdToken: async () => uid } : null;
            },
        },
        addEventListener(fn: () => void) {
            account.listeners.add(fn);
            return () => account.listeners.delete(fn);
        },
    },
}));

class OfflineSocket extends EventTarget {
    readyState = 0;
    frames: Uint8Array[] = [];
    send(data: Uint8Array) {
        this.frames.push(data);
    }
    close() {
        this.readyState = 3;
    }
}

afterEach(() => {
    account.change();
    vi.unstubAllGlobals();
});

it.each(["private-room", "demo"])("isolates offline sync for %s through account changes", async project => {
    vi.stubGlobal("WebSocket", OfflineSocket);
    const room = "projects/" + project;
    const legacy = createPersistence(room, new Y.Doc());
    await legacy.whenSynced;
    legacy.doc.getArray().push(["legacy"]);
    await legacy.destroy();

    account.change("alice");
    const open = () => createMinimalProjectConnection(project);
    const alice = await open();
    alice.doc.getArray().push(["pending"]);
    const second = await open();
    expect(second.doc.getArray().toArray()).toEqual(["pending"]);
    const delayed = open();
    const token = alice.provider.getToken();
    account.change("bob");
    await expect(delayed).rejects.toThrow();
    if (project !== "demo") await expect(token).rejects.toThrow("account changed");
    expect(alice.provider.isAttached).toBe(false);
    expect(second.provider.isAttached).toBe(false);
    await expect(connectProjectDoc(alice.doc, project)).rejects.toThrow("reuse");

    const server = new Y.Doc();
    server.getArray().push(["server"]);
    const peer = new Y.Doc();
    server.on("update", update => Y.applyUpdate(peer, update));
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));

    // Inspect the actual outbound handshake response and independently queued writes.
    function submit(client: typeof alice) {
        const socket = client.provider.configuration.websocketProvider.webSocket as unknown as OfflineSocket;
        socket.readyState = 1;
        const request = encoding.createEncoder();
        encoding.writeVarString(request, room);
        encoding.writeVarUint(request, 0);
        sync.writeSyncStep1(request, server);
        const start = socket.frames.length;
        client.provider.onMessage(new MessageEvent("message", { data: encoding.toUint8Array(request) }));
        return socket.frames.slice(start).map((frame, index) => {
            const reply = decoding.createDecoder(frame);
            expect(decoding.readVarString(reply)).toBe(room);
            expect(decoding.readVarUint(reply)).toBe(0);
            expect(decoding.readVarUint(reply)).toBe(index === 0 ? sync.messageYjsSyncStep2 : sync.messageYjsUpdate);
            return decoding.readVarUint8Array(reply);
        });
    }

    const bob = await open();
    expect(bob.doc.getArray().toArray()).toEqual([]);
    Y.applyUpdate(bob.doc, Y.encodeStateAsUpdate(server), bob.provider);
    bob.doc.getArray().push(["bob"]);
    expect(bob.doc.getArray().toArray()).toEqual(["server", "bob"]);
    const bobUpdates = submit(bob);
    expect(bobUpdates).toHaveLength(2);
    for (const update of bobUpdates) Y.applyUpdate(server, update);
    expect(server.getArray().toArray()).toEqual(["server", "bob"]);
    expect(peer.getArray().toArray()).toEqual(["server", "bob"]);
    account.change();
    if (project === "demo") {
        const guest = await open();
        expect(guest.doc.getArray().toArray()).toEqual([]);
        guest.doc.getArray().push(["guest"]);
    } else await expect(open()).rejects.toThrow("Authentication required");

    account.change("alice");
    const restored = await open();
    expect(restored.doc.getArray().toArray()).toEqual(["pending"]);
    const [update, ...later] = submit(restored);
    expect(later).toEqual([]);
    for (let i = 0; i < 2; i++) {
        Y.applyUpdate(server, update);
        expect(server.getArray().toArray().sort()).toEqual(["bob", "pending", "server"]);
        expect(peer.getArray().toArray().sort()).toEqual(["bob", "pending", "server"]);
    }
    const untouched = createPersistence(room, new Y.Doc());
    await untouched.whenSynced;
    expect(untouched.doc.getArray().toArray()).toEqual(["legacy"]);
    await untouched.destroy();
    await restored.dispose();
});

it("blocks a queued send before the other tab's Firebase callback runs", async () => {
    vi.stubGlobal("WebSocket", OfflineSocket);
    account.change("alice");
    const { provider } = await createMinimalProjectConnection("delayed-tab");
    const transport = provider.configuration.websocketProvider;
    const socket = transport.webSocket as unknown as OfflineSocket;
    socket.readyState = 1;
    const queued = transport.send.bind(transport);
    const key = sessionRevocationKey("alice");
    localStorage.setItem(key, crypto.randomUUID());
    queued(new Uint8Array([1]));
    expect(socket.frames).toHaveLength(0);
    window.dispatchEvent(new StorageEvent("storage", { key }));
    expect(provider.isAttached).toBe(false);
    expect(socket.readyState).toBe(3);
});
