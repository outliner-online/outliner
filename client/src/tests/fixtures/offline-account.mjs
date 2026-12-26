// Vite-only Playwright entry. Use the same Auth instance and provider as the editor.
import { Project } from "$shared/app-schema";
import { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut } from "firebase/auth";
import * as Y from "yjs";
import { userManager } from "../../auth/UserManager";
import { connectProjectDoc } from "../../lib/yjs/connection";
import { createPersistence } from "../../lib/yjsPersistence";

const auth = userManager.auth;
if (!["localhost", "127.0.0.1"].includes(auth.emulatorConfig?.host)) throw new Error("Local Auth emulator required");
let doc, provider, release;
let project;
const accepted = [];

async function disconnect(interruptTransport = false) {
    const disconnected = new Promise(resolve => {
        const onDisconnect = () => {
            provider.off("disconnect", onDisconnect);
            resolve();
        };
        provider.on("disconnect", onDisconnect);
    });
    // Leave automatic reconnect enabled when simulating network loss.
    if (interruptTransport) provider.configuration.websocketProvider.webSocket.close();
    else provider.disconnect();
    await disconnected;
}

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
    async open(id, withPage = false) {
        doc = new Y.Doc({ guid: id });
        project = undefined;
        let pageId;
        if (withPage) {
            project = Project.fromDoc(doc);
            const page = project.addPage("Offline page", auth.currentUser.uid);
            page.items.addNode(auth.currentUser.uid).updateText("base");
            pageId = page.id;
        }
        ({ provider } = await connectProjectDoc(doc, id));
        accepted.length = 0;
        provider.on("stateless", ({ payload }) => {
            const prefix = "outliner:submission-accepted:";
            if (payload.startsWith(prefix)) accepted.push(payload.slice(prefix.length));
        });
        return pageId;
    },
    accepted: () => accepted,
    disconnect,
    connect: () => provider.connect(),
    pageText(pageId) {
        if (!doc.getMap("orderedTree").size) return;
        project ??= Project.fromDoc(doc);
        return project.findPage(pageId)?.items.at(0)?.text;
    },
    append(pageId, value) {
        const item = project.findPage(pageId).items.at(0);
        let bytes;
        doc.once("update", update => bytes = Array.from(update));
        item.insertTextAt(item.text.length, value);
        return bytes;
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
    async retry(offlineEdit) {
        await disconnect();
        doc.getArray("offlineEdits").push([offlineEdit]);
        await provider.connect();
    },
};
