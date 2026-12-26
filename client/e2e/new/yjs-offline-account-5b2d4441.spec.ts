import { expect, type Page, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { CatalogBrowserServer } from "../utils/catalogBrowserServer";
import { configureCatalogPage } from "../utils/catalogBrowserUi";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";

registerCoverageHooks();

const fixture = (page: Page, action: string, ...args: unknown[]) =>
    page.evaluate(([method, ...params]) => (globalThis as any).offlineFixture[method as string](...params), [action,
        ...args]);

async function load(page: Page, port: number) {
    await configureCatalogPage(page, port);
    await page.route("**/offline-account-fixture", route => route.fulfill({
        contentType: "text/html",
        body: '<script type="module" src="/src/tests/fixtures/offline-account.mjs"></script>',
    }));
    await page.goto("/offline-account-fixture");
    await ready(page);
}

async function ready(page: Page) {
    // Wait for UserManager's built-in test-mode sign-in before selecting isolated identities.
    await page.waitForFunction(() => (globalThis as any).offlineFixture?.email() === "test@example.com");
}

for (const demo of [false, true]) {
    test(`offline account switch and retry in ${demo ? "demo" : "private room"}`, async ({ browser, page }, info) => {
        test.setTimeout(180000);
        const server = await CatalogBrowserServer.start(info);
        const peer = await browser.newPage();
        const tab = await page.context().newPage();
        const projectId = demo ? "demo" : randomUUID();
        const alice = randomUUID() + "@example.test";
        const bob = randomUUID() + "@example.test";
        const pending = "pending-" + randomUUID();
        const room = () => server.request("offlineEdits", { projectId });
        const sent: Buffer[] = [];
        let offline = true;
        let dropAck = false;
        let droppedAcks = 0;
        try {
            for (const client of [page, tab, peer]) await load(client, server.port);
            const a = await fixture(page, "create", alice);
            const b = await fixture(peer, "create", bob);
            expect(a).not.toEqual(b);
            if (!demo) {
                const response = await page.request.patch(
                    `http://127.0.0.1:58080/v1/projects/outliner-d57b0/databases/(default)/documents/projectUsers/${projectId}`,
                    {
                        headers: { Authorization: "Bearer owner" },
                        data: {
                            fields: {
                                accessibleUserIds: {
                                    arrayValue: { values: [a, b].map(stringValue => ({ stringValue })) },
                                },
                            },
                        },
                    },
                );
                expect(response.ok()).toBe(true);
            }
            await fixture(peer, "open", projectId);
            await expect.poll(() => fixture(peer, "synced")).toBe(true);
            await fixture(peer, "edit", "server");
            await expect.poll(room).toEqual(["server"]);
            await fixture(page, "legacy", projectId, true);
            for (const client of [page, tab]) {
                await client.routeWebSocket(`ws://localhost:${server.port}/**`, socket => {
                    if (offline) return socket.close();
                    const remote = socket.connectToServer();
                    remote.onMessage(data => {
                        if (dropAck && Buffer.from(data).includes("outliner:submission-accepted:")) {
                            droppedAcks++;
                            return;
                        }
                        socket.send(data);
                    });
                    socket.onMessage(data => {
                        sent.push(Buffer.from(data));
                        remote.send(data);
                    });
                });
            }
            await fixture(page, "open", projectId);
            await fixture(page, "edit", pending);
            await expect.poll(() => fixture(tab, "email")).toBe(alice);
            await fixture(tab, "open", projectId);
            expect(await fixture(tab, "read")).toEqual([pending]);
            await fixture(tab, "delayHydration", projectId);
            await fixture(page, "login", bob);
            await expect.poll(() => fixture(tab, "attached")).toBe(false);
            offline = false;
            expect(await fixture(tab, "resume")).toEqual(["AbortError", "refused", []]);
            await fixture(page, "open", projectId);
            await expect.poll(() => fixture(page, "read")).toEqual(["server"]);
            await fixture(page, "edit", "bob");
            await expect.poll(room).toEqual(["bob", "server"]);
            await expect.poll(() => fixture(peer, "read")).toEqual(["bob", "server"]);
            await fixture(page, "logout");
            if (demo) {
                await fixture(page, "open", projectId);
                await expect.poll(() => fixture(page, "read")).toEqual(["bob", "server"]);
            } else await expect(fixture(page, "open", projectId)).rejects.toThrow("Authentication required");
            expect(sent.some(frame => frame.includes("bob"))).toBe(true);
            expect(sent.some(frame => frame.includes(pending) || frame.includes("legacy"))).toBe(false);
            expect(await room()).toEqual(["bob", "server"]);
            await page.reload();
            await ready(page);
            await fixture(page, "login", alice);
            dropAck = true;
            await fixture(page, "open", projectId);
            const expected = ["bob", pending, "server"];
            await expect.poll(room).toEqual(expected);
            await expect.poll(() => fixture(peer, "read")).toEqual(expected);
            const deliveries = () => sent.filter(frame => frame.includes(pending));
            await expect.poll(() => droppedAcks).toBeGreaterThan(0);
            const [original] = deliveries();
            expect(deliveries()).toHaveLength(1);
            dropAck = false;
            await fixture(page, "retry", "z");
            await expect.poll(deliveries).toEqual([original, original]);
            await expect.poll(room).toEqual([...expected, "z"]);
            await expect.poll(() => fixture(peer, "read")).toEqual([...expected, "z"]);
            expect(await fixture(page, "legacy", projectId, false)).toEqual(["legacy"]);
        } finally {
            await peer.close();
            await tab.close();
            await server.close();
        }
    });
}
