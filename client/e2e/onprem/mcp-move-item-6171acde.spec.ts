import { expect, test } from "@playwright/test";
import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import * as Y from "yjs";
import { login, stackFor } from "./helpers";

test("an open outline follows an MCP reorder with its nested child", async ({ page }, info) => {
    const stack = stackFor(info);
    const server = fork("tests/mcp-move-browser.ts", [], {
        cwd: path.resolve("../server"),
        execArgv: ["--loader", "ts-node/esm", "--loader", "./tests/loaders/pin-server-deps.mjs"],
        env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1", NODE_ENV: "test" },
    });
    try {
        const [{ projectId, a, b, child, state }] = await once(server, "message");
        const doc = new Y.Doc();
        Y.applyUpdate(doc, Buffer.from(state, "base64"));
        await stack.start();
        await stack.seedProjectDocument(projectId, "Private", doc);
        await login(page, stack);
        await page.goto(stack.origin + "/Private/Move");
        const tree = page.getByTestId("outliner-base");
        const rows = tree.getByRole("treeitem");
        const order = () => rows.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-item-id")));
        const nested = tree.locator(`[data-item-id="${child}"]`);
        await expect(nested).toBeVisible();
        await expect.poll(order).toEqual([a, child, b]);
        const navigations: string[] = [];
        page.on("framenavigated", frame => navigations.push(frame.url()));
        const moved = once(server, "message");
        server.send("move");
        const [{ update, order: ids, nested: children }] = await moved;
        expect(ids).toEqual([b, a]);
        expect(children).toEqual([child]);
        Y.applyUpdate(doc, Buffer.from(update, "base64"));
        const live = await stack.readProjectDocument(projectId);
        if (!live || !("merge" in live) || typeof live.merge !== "function") {
            throw Error("Expected the open tab's live room");
        }
        live.merge(doc);
        await expect.poll(order).toEqual([b, a, child]);
        await expect(nested).toBeVisible();
        await expect(nested).toHaveAttribute("aria-level", "2");
        await expect(nested).toContainText("Nested");
        expect(navigations).toEqual([]);
    } finally {
        server.kill();
        await stack.stop();
    }
});
