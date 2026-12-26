import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { messageYjsSyncStep2, messageYjsUpdate } from "y-protocols/sync";
import { CatalogBrowserServer } from "../utils/catalogBrowserServer";
import {
    captureOfflineSubmissions,
    offlineFixture as fixture,
    offlineReady as ready,
    openOfflineRoom,
} from "../utils/catalogBrowserUi";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";

registerCoverageHooks();

for (const demo of [false, true]) {
    test(`offline account switch and retry in ${demo ? "demo" : "private room"}`, async ({ browser, page }, info) => {
        test.setTimeout(180000);
        const server = await CatalogBrowserServer.start(info);
        const peer = await browser.newPage();
        const tab = await page.context().newPage();
        const projectId = demo ? "demo" : randomUUID();
        const pending = "pending-" + randomUUID();
        const room = () => server.request("offlineEdits", { projectId });
        try {
            const { alice, bob } = await openOfflineRoom(server, page, peer, projectId, tab);
            await fixture(page, "legacy", projectId, true);
            const trace = await captureOfflineSubmissions(server.port, page, tab);
            trace.offline = true;
            await fixture(page, "open", projectId);
            await fixture(page, "edit", pending);
            await expect.poll(() => fixture(tab, "email")).toBe(alice);
            await fixture(tab, "open", projectId);
            expect(await fixture(tab, "read")).toEqual([pending]);
            await fixture(tab, "delayHydration", projectId);
            await fixture(page, "login", bob);
            await expect.poll(() => fixture(tab, "attached")).toBe(false);
            trace.offline = false;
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
            expect(trace.frames.some(frame => frame.includes("bob"))).toBe(true);
            expect(trace.frames.some(frame => frame.includes(pending) || frame.includes("legacy"))).toBe(false);
            expect(await room()).toEqual(["bob", "server"]);
            await page.reload();
            await ready(page);
            await fixture(page, "login", alice);
            trace.dropAck = true;
            await fixture(page, "open", projectId);
            const expected = ["bob", pending, "server"];
            await expect.poll(room).toEqual(expected);
            await expect.poll(() => fixture(peer, "read")).toEqual(expected);
            const deliveries = () => trace.frames.filter(frame => frame.includes(pending));
            await expect.poll(() => trace.droppedAcks).toBeGreaterThan(0);
            const [original] = deliveries();
            expect(deliveries()).toHaveLength(1);
            trace.dropAck = false;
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

test("automatic reconnect retains a dependency-blocked embedded page edit across restart",
    async ({ browser, page }, info) => {
        test.setTimeout(180000);
        const server = await CatalogBrowserServer.start(info);
        const peer = await browser.newPage();
        const projectId = randomUUID();
        try {
            const { writerId, peerId } = await openOfflineRoom(server, page, peer, projectId);
            const trace = await captureOfflineSubmissions(server.port, page);
            const pageId = await fixture(page, "open", projectId, true);
            const peerText = () => fixture(peer, "pageText", pageId);
            const journal = () => server.request("offlineJournal", { projectId, pageId });
            await expect.poll(peerText).toBe("base");
            const live = await fixture(page, "append", pageId, "-live");
            await expect.poll(peerText).toBe("base-live");
            await expect.poll(() => fixture(page, "accepted")).toHaveLength(2);

            trace.offline = true;
            await fixture(page, "disconnect", true);
            trace.withhold = await fixture(page, "append", pageId, "-parent");
            const pending = await fixture(page, "append", pageId, "-child");
            expect(trace.submissions).toHaveLength(2);
            trace.offline = false;
            await expect.poll(() => trace.submissions.length, { timeout: 15000 }).toBe(4);
            const [initial, edit, parent, child] = trace.submissions;
            const room = `projects/${projectId}`;
            // Initial sync computes a diff. Its original ingress bytes are the
            // provider's Step2 payload, while later edits have local update events.
            expect(initial).toMatchObject({ room, type: messageYjsSyncStep2 });
            expect([edit, parent, child]).toMatchObject(
                [live, trace.withhold, pending].map(bytes => ({ room, bytes, type: messageYjsUpdate })),
            );
            expect(new Set(trace.submissions.map(frame => frame.submissionId)).size).toBe(4);
            await expect.poll(() => fixture(page, "accepted")).toEqual([initial, edit, child].map(s => s.submissionId));
            const ingress = ({ submissionId, bytes }: typeof child) => ({
                submissionId,
                bytes,
                principal: writerId,
                principalUnknown: false,
                actorId: writerId,
                actorType: "human",
                source: "browser",
            });
            const before = await journal();
            expect(before).toMatchObject({
                text: "base-live",
                pending: true,
                records: [{ principal: peerId }, ingress(initial), ingress(edit), ingress(child)],
            });
            expect(await peerText()).toBe("base-live");

            // Neither browser may repair missing server data during recovery.
            trace.offline = true;
            await fixture(page, "disconnect", true);
            await fixture(peer, "disconnect");
            await server.request("restart", {});
            expect(await journal()).toEqual(before);
            await fixture(peer, "connect");
            await expect.poll(() => fixture(peer, "synced")).toBe(true);
            expect(await peerText()).toBe("base-live");
            trace.withhold = undefined;
            trace.offline = false;
            await expect.poll(peerText, { timeout: 15000 }).toBe("base-live-parent-child");
            expect(trace.submissions.slice(4)).toEqual([parent]);
            expect(await journal()).toEqual({
                text: "base-live-parent-child",
                pending: false,
                records: [...before.records, expect.objectContaining(ingress(parent))],
            });
        } finally {
            await peer.close();
            await server.close();
        }
    });
