// Vite-only Playwright entry. Use the same Auth instance and provider as the editor.
import { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut } from "firebase/auth";
import * as encoding from "lib0/encoding";
import { writeSyncStep1 } from "y-protocols/sync";
import * as Y from "yjs";
import { userManager } from "../../auth/UserManager";
import { connectProjectDoc } from "../../lib/yjs/connection";
import { createPersistence } from "../../lib/yjsPersistence";

const auth = userManager.auth;
if (!["localhost", "127.0.0.1"].includes(auth.emulatorConfig?.host)) throw new Error("Local Auth emulator required");
let doc, provider, release;
window.offlineFixture = {
    email: () => auth.currentUser?.email,
    create: async email => (await createUserWithEmailAndPassword(auth, email, "fixture-password")).user.uid,
    login: async email => {
        await signInWithEmailAndPassword(auth, email, "fixture-password");
    },
    logout: () => signOut(auth),
    async legacy(id, seed) {
        const cache = createPersistence("projects/" + id, new Y.Doc());
        await cache.whenSynced;
        const edits = cache.doc.getArray("offlineEdits");
        if (seed) edits.push(["legacy"]);
        await cache.destroy();
        return edits.toArray();
    },
    async open(id) {
        doc = new Y.Doc({ guid: id });
        ({ provider } = await connectProjectDoc(doc, id));
    },
    async delayHydration(id) {
        // Queue a real IDB open behind a blocked version upgrade. The extra
        // connection keeps the upgrade blocked even after the providers close.
        const name = "container-" + JSON.stringify(["cloud", auth.currentUser.uid, "projects/" + id]);
        const hold = indexedDB.open(name);
        const blocker = await new Promise((resolve, reject) => {
            hold.onsuccess = () => resolve(hold.result);
            hold.onerror = () => reject(hold.error);
        });
        const upgrade = indexedDB.open(name, blocker.version + 1);
        await new Promise((resolve, reject) => {
            upgrade.onblocked = resolve;
            upgrade.onerror = () => reject(upgrade.error);
            upgrade.onsuccess = () => upgrade.result.close();
        });
        const late = new Y.Doc();
        const pending = connectProjectDoc(late, id).then(() => "connected", error => error.name);
        const stale = provider;
        release = async () => {
            blocker.close();
            const result = await pending;
            const token = await stale.getToken().then(() => "issued", () => "refused");
            return [result, token, late.getArray("offlineEdits").toArray()];
        };
    },
    resume: () => release(),
    synced: () => provider.isSynced,
    attached: () => provider.isAttached,
    read: () => doc.getArray("offlineEdits").toArray().sort(),
    edit: value => doc.getArray("offlineEdits").push([value]),
    retry() {
        // A peer asking from an empty vector forces the provider to resend the same structs.
        const encoder = encoding.createEncoder();
        encoding.writeVarString(encoder, provider.configuration.name);
        encoding.writeVarUint(encoder, 0);
        writeSyncStep1(encoder, new Y.Doc());
        provider.onMessage(new MessageEvent("message", { data: encoding.toUint8Array(encoder) }));
    },
};
