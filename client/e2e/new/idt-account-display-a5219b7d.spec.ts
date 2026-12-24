import "../utils/registerAfterEachSnapshot";
import { expect, test } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { installCatalogControls, navigateCatalog } from "../utils/catalogBrowserUi";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();

// Use the Functions package's SDK against the local suite only. Never change
// the shared test user's claims. Each run owns its synthetic admin and agent.
const sdk = createRequire(new URL("../../../functions/package.json", import.meta.url));
let projectName: string;
let pageName: string;

test.beforeEach(async ({ page }, info) => {
    ({ projectName, pageName } = await TestHelpers.seedProjectAndNavigate(page, info, ["Identity example"]));
});

test("admin roster, unverified comment matches and unresolved local snapshots", async ({ page, request }) => {
    process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:" + (process.env.FIREBASE_AUTH_PORT || "59099");
    process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:" + (process.env.FIREBASE_FIRESTORE_PORT || "58080");
    for (const host of [process.env.FIREBASE_AUTH_EMULATOR_HOST, process.env.FIRESTORE_EMULATOR_HOST]) {
        expect(host).toMatch(/^127\.0\.0\.1:\d+$/);
    }
    const { initializeApp, deleteApp } = sdk("firebase-admin/app");
    const { getAuth } = sdk("firebase-admin/auth");
    const { getFirestore, FieldValue } = sdk("firebase-admin/firestore");
    const app = initializeApp({ projectId: "outliner-d57b0" }, randomUUID());
    const auth = getAuth(app);
    const db = getFirestore(app);
    const projectId = await page.evaluate(() => (globalThis as any).__YJS_STORE__.currentProjectId);
    expect(projectId).toBeTruthy();
    // Keep only the seeded identities across the account switch, never a page or item handle.
    const { pageId, id } = await page.evaluate(expected => {
        const current = (globalThis as any).generalStore.currentPage;
        const row = current?.items.at(0);
        if (current?.text !== expected || !current.id || !row?.id || row.text !== "Identity example") {
            throw new Error("Unexpected seeded page or item");
        }
        return { pageId: current.id as string, id: row.id as string };
    }, pageName);
    const roster = db.collection("projectUsers").doc(projectId);
    const agent = "agent:" + randomBytes(64).toString("hex");
    const registry = db.collection("agentAccounts").doc(agent);
    const password = randomUUID();
    const email = randomUUID() + "@example.org";
    const incarnation = randomUUID();
    const { uid } = await auth.createUser({ email, password, displayName: "Ada Example" });
    const unknown = randomUUID();
    try {
        await auth.setCustomUserClaims(uid, { role: "admin", agentOwnerIncarnation: incarnation });
        await registry.create({ id: agent, ownerUid: uid, incarnation, name: "Scout", generation: 0, state: "active" });
        await roster.update({ accessibleUserIds: FieldValue.arrayUnion(uid, agent, unknown) });
        await installCatalogControls(page);
        const base = "/" + encodeURIComponent(projectName);
        const route = base + "/" + encodeURIComponent(pageName);
        await page.evaluate(async credentials => {
            const manager = (globalThis as any).__USER_MANAGER__;
            if (!manager.auth.emulatorConfig) throw new Error("Auth emulator required");
            await manager.loginWithEmailPassword(credentials.email, credentials.password);
        }, { email, password });
        await navigateCatalog(page, base + "/-/settings");
        const members = page.getByRole("list", { name: "Project members" });
        await expect(members).toBeVisible();
        const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const memberRow = (id: string, label: string) => members.locator(":scope > li").filter({
            hasText: new RegExp(`^${literal(id)}\\s*—\\s*${literal(label)}$`),
        });
        await expect(memberRow(uid, "Ada Example")).toBeVisible();
        await expect(memberRow(agent, "Scout (agent, owned by you)")).toBeVisible();
        await expect(members.getByText(unknown, { exact: true })).toBeVisible();
        await expect(members).not.toContainText(email);

        await navigateCatalog(page, route);
        // goto can resolve while the newly signed-in viewer's page is still loading.
        const fixture = { uid, projectId, pageId, pageName, id };
        await page.waitForFunction(({ uid, projectId, pageId, pageName, id }) => {
            const w = globalThis as any;
            const current = w.generalStore.currentPage;
            return w.__USER_MANAGER__.auth.currentUser?.uid === uid
                && current?.id === pageId && current.text === pageName
                && w.__YJS_STORE__.syncedProjectIdFor(current.ydoc) === projectId
                && current.items.at(0)?.id === id
                && w.generalStore.activeViewModel?.getViewModel(id)?.original.ydoc === current.ydoc;
        }, fixture, { timeout: 15000 });
        const authors = [uid, agent, unknown, uid + " "];
        const key = "snapshot:" + projectName + "/" + pageName;
        await page.evaluate(({ authors, key, target }) => {
            const w = globalThis as any;
            const current = w.generalStore.currentPage;
            const item = current?.items.at(0);
            if (
                w.__USER_MANAGER__.auth.currentUser?.uid !== target.uid || current?.id !== target.pageId
                || item?.id !== target.id || w.__YJS_STORE__.syncedProjectIdFor(item.ydoc) !== target.projectId
            ) {
                throw new Error("Fixture binding changed before comment setup");
            }
            for (const author of authors) item.addComment(author, "Example");
            localStorage.setItem(key, JSON.stringify(authors.map((author, i) => ({
                author,
                id: String(i),
                timestamp: 1000 + i,
                content: "Example",
            }))));
        }, { authors, key, target: fixture });
        await page.locator(`[data-item-id="${id}"] .item-content`).hover();
        await page.getByTestId("comment-button-" + id).click();
        const thread = page.getByTestId("comment-thread");
        await expect(thread.locator(".identity-hint")).toHaveText([
            "Unverified match: Ada Example",
            "Unverified match: Scout (agent, owned by you)",
        ]);
        await expect(thread.locator(".author")).toHaveText(authors.map(value => value + ":"));
        expect(await page.evaluate(id => {
            const rows = (globalThis as any).generalStore.currentPage.items;
            const item = Array.from(rows as Iterable<any>).find(row => row.id === id);
            return item.comments.toArray().map((entry: Map<string, string>) => entry.get("author"));
        }, id)).toEqual(authors);

        // A Yjs author-only edit changes the hint, never the roster or permissions.
        await page.evaluate(({ id, uid }) => {
            const rows = (globalThis as any).generalStore.currentPage.items;
            const item = Array.from(rows as Iterable<any>).find(row => row.id === id);
            item.comments.toArray()[2].set("author", uid);
        }, { id, uid });
        await expect(thread.locator(".identity-hint")).toHaveText([
            "Unverified match: Ada Example",
            "Unverified match: Scout (agent, owned by you)",
            "Unverified match: Ada Example",
        ]);

        await registry.update({ name: "Reed", state: "deleted", generation: 1 });
        await roster.update({ accessibleUserIds: FieldValue.arrayRemove(agent) });
        await page.getByTestId("comment-button-" + id).click();
        await page.getByTestId("comment-button-" + id).click();
        await expect(thread.locator(".identity-hint")).toHaveText([
            "Unverified match: Ada Example",
            "Unverified match: Reed (agent, owned by you)",
            "Unverified match: Ada Example",
        ]);
        await navigateCatalog(page, route + "/diff");
        await expect(page.getByText(agent, { exact: true })).toBeVisible();
        await expect(page.locator(".identity-hint")).toHaveCount(0);
        await expect(page.getByText(unknown, { exact: true })).toBeVisible();
        expect(await page.evaluate(key =>
            JSON.parse(localStorage.getItem(key)!).map(
                (row: { author: string; }) => row.author,
            ), key)).toEqual(authors);

        // Keep project read access but remove the independent permissions.
        await auth.setCustomUserClaims(uid, {});
        const idToken = await page.evaluate(expected => {
            const session = (globalThis as any).__USER_MANAGER__.auth;
            if (!session.emulatorConfig || session.currentUser?.uid !== expected) {
                throw new Error("Expected fixture session");
            }
            return session.currentUser.getIdToken(true);
        }, uid);
        const rosterUrl = "http://127.0.0.1:57070/outliner-d57b0/us-central1/getProjectUsers";
        const denied = page.waitForResponse(response =>
            response.request().method() === "POST" && response.url() === rosterUrl && response.status() === 403
        );
        await navigateCatalog(page, base + "/-/settings");
        expect((await denied).status()).toBe(403);
        await expect(members).toHaveCount(0);
        // Chromium can discard the UI response across navigation. Check the same viewer's denial independently.
        const denial = await request.post(rosterUrl, {
            data: { idToken, projectId },
            maxRedirects: 0,
            failOnStatusCode: false,
        });
        expect(denial.status()).toBe(403);
        const exactDenial = await denial.json().then(
            body => isDeepStrictEqual(body, { error: "Access denied" }),
            () => false,
        );
        expect(exactDenial).toBe(true);
        // A retained thread can mount during navigation, before the toggle is inspected.
        let viewerLookup = false;
        page.on("response", response => {
            if (new URL(response.url()).pathname !== "/api/comment-identities") return;
            const lookup = response.request();
            if (lookup.method() !== "POST" || response.status() !== 200) return;
            const target = lookup.postDataJSON();
            if (target?.projectId === projectId && target.itemId === id) viewerLookup = true;
        });
        await navigateCatalog(page, route);
        const item = page.locator(`[data-item-id="${id}"]`);
        await item.locator(".item-content").hover();
        // Same-project navigation can preserve the open thread. Clicking again would close it.
        const toggle = item.getByTestId("comment-button-" + id);
        if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        await expect(item.getByTestId("comment-thread")).toBeVisible();
        await expect(thread.locator(".identity-hint")).toHaveText([
            "Unverified match: Ada Example",
            "Unverified match: Ada Example",
        ]);
        await expect(thread.getByText(agent + ":", { exact: true })).toBeVisible();
        await expect(page.getByText(/Reed/)).toHaveCount(0);
        expect(viewerLookup).toBe(true);
    } finally {
        await roster.update({ accessibleUserIds: FieldValue.arrayRemove(uid, agent, unknown) });
        await registry.delete();
        await auth.deleteUser(uid);
        await deleteApp(app);
    }
});
