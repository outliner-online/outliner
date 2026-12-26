import { expect, test } from "@playwright/test";
import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { login, stackFor } from "./helpers";

test("browser Undo removes its local edit and preserves the live MCP agent edit", async ({ page }, info) => {
    const stack = stackFor(info);
    const server = fork("tests/mcp-agent-undo-browser.ts", [String(stack.backendPort), stack.dataDir], {
        cwd: path.resolve("../server"),
        execArgv: ["--loader", "ts-node/esm", "--loader", "./tests/loaders/pin-server-deps.mjs"],
        env: {
            ...process.env,
            TS_NODE_TRANSPILE_ONLY: "1",
            NODE_ENV: "test",
            OUTLINER_LOCAL_PASSWORD: stack.password,
            FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:59099",
            FIRESTORE_EMULATOR_HOST: "127.0.0.1:58080",
        },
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
        const [{ itemId }] = await receive();
        await stack.startGateway();
        await login(page, stack);
        await page.goto(stack.origin + "/Private/Undo");
        const row = page.getByTestId("outliner-base").locator(`[data-item-id="${itemId}"]`);
        const undo = page.getByTestId("toolbar-undo");
        await expect(row).toContainText("Alpha");
        await expect(undo).toBeDisabled();
        await row.locator(".item-text").click();
        await page.keyboard.press("End");
        await page.keyboard.type(" local");
        await expect(row).toContainText("Alpha local");
        await expect(undo).toBeEnabled();
        const edited = receive();
        server.send("edit");
        expect((await edited)[0]).toEqual({ edited: true });
        await expect(row).toContainText("Beta local");
        await undo.click();
        await expect(row.locator(".item-text")).toHaveText("Beta");
        await expect(undo).toBeDisabled();
        completed = true;
    } finally {
        if (server.exitCode === null && server.signalCode === null) {
            if (completed && server.connected) server.disconnect();
            else server.kill();
            await exited;
        }
        await stack.stop();
    }
});
