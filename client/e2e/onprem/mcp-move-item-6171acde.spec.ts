import { expect, test } from "@playwright/test";
import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { login, stackFor } from "./helpers";

registerCoverageHooks();

test("an open outline follows an MCP reorder with its nested child", async ({ page }, info) => {
    const stack = stackFor(info);
    const server = fork("tests/mcp-move-browser.ts", [String(stack.backendPort), stack.dataDir], {
        cwd: path.resolve("../server"),
        execArgv: ["--loader", "ts-node/esm", "--loader", "./tests/loaders/pin-server-deps.mjs"],
        env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1", NODE_ENV: "test", OUTLINER_LOCAL_PASSWORD: stack.password },
    });
    const exited = once(server, "exit");
    const receive = () => Promise.race([
        once(server, "message"),
        exited.then(([code]) => {
            throw Error(`MCP fixture exited early (${code})`);
        }),
    ]);
    let completed = false;
    try {
        const [{ a, b, child }] = await receive();
        await stack.startGateway();
        await login(page, stack);
        await page.goto(stack.origin + "/Private/Move");
        const tree = page.getByTestId("outliner-base");
        const rows = tree.getByRole("treeitem");
        const order = () => rows.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-item-id")));
        const nested = tree.locator(`[data-item-id="${child}"]`);
        await expect(nested).toBeVisible();
        await expect.poll(order).toEqual([a, child, b]);
        await expect(nested).toHaveAttribute("aria-level", "2");
        const navigations: string[] = [];
        page.on("framenavigated", frame => navigations.push(frame.url()));
        const moved = receive();
        server.send("move");
        const [{ order: ids, nested: children }] = await moved;
        completed = true;
        expect(ids).toEqual([b, a]);
        expect(children).toEqual([child]);
        await expect.poll(order).toEqual([b, a, child]);
        await expect(nested).toBeVisible();
        await expect(nested).toHaveAttribute("aria-level", "2");
        await expect(nested).toContainText("Nested");
        expect(navigations).toEqual([]);
    } finally {
        if (server.exitCode === null && server.signalCode === null) {
            if (completed && server.connected) server.disconnect();
            else server.kill();
            await exited;
        }
        await stack.stop();
    }
});
