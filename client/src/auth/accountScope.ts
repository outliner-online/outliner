import type { Doc } from "yjs";
import { isOnPrem } from "../lib/deployment";

// A caller-owned document retains its updates even after provider disposal.
const owners = new WeakMap<Doc, string>();

export function roomScope(uid: string | undefined, room: string) {
    return JSON.stringify([isOnPrem ? "local" : "cloud", uid ?? null, room]);
}

export function bindRoomScope(doc: Doc, owner: string) {
    if (owners.has(doc) && owners.get(doc) !== owner) throw new Error("Cannot reuse another account's Y.Doc");
    owners.set(doc, owner);
}

export function boundRoomScope(doc: Doc) {
    return owners.get(doc);
}

export function sessionRevocationKey(uid: string | null): string {
    return "outliner:session-ended:" + JSON.stringify(uid);
}

export function watchRevocation(uid: string | undefined, invalidate: () => void) {
    const key = sessionRevocationKey(uid ?? null);
    function read() {
        try {
            return window.localStorage.getItem(key);
        } catch {
            return undefined;
        }
    }
    const initial = read();
    const revoked = () => read() !== initial;
    const changed = (event: StorageEvent) => {
        if (event.key === key && revoked()) invalidate();
    };
    if (typeof window !== "undefined") window.addEventListener("storage", changed);
    return {
        revoked,
        dispose() {
            if (typeof window !== "undefined") window.removeEventListener("storage", changed);
        },
    };
}
