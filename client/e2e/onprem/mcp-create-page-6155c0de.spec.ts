import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as Y from "yjs";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { login, stackFor } from "./helpers";

registerCoverageHooks();

test("private page navigation opens the public ID returned by create_page", async ({ page }, info) => {
    const file = info.outputPath("pages.json");
    execFileSync(process.execPath, [
        "--loader",
        "ts-node/esm",
        "--loader",
        "./tests/loaders/pin-server-deps.mjs",
        "tests/mcp-create-page-browser.ts",
        file,
    ], { cwd: path.resolve("../server"), env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1", NODE_ENV: "test" } });
    const { projectId, pages, state } = JSON.parse(readFileSync(file, "utf8"));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(state, "base64"));
    const stack = stackFor(info);
    await stack.start();
    try {
        await stack.seedProjectDocument(projectId, "Private", doc);
        await login(page, stack);
        for (const { title, pageId, itemId, text } of pages) {
            await page.goto(`${stack.origin}/Private/${encodeURIComponent(title)}`);
            await expect(page.getByTestId("outliner-base").locator(`[data-item-id="${pageId}"]`)).toContainText(title);
            await expect(page.getByTestId("outliner-base").locator(`[data-item-id="${itemId}"]`)).toContainText(text);
        }
    } finally {
        await stack.stop();
    }
});
