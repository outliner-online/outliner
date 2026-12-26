/** @feature MCP-a183ec72 */
import { expect, test } from "@playwright/test";
import { CatalogBrowserServer } from "../utils/catalogBrowserServer";
import { configureCatalogPage } from "../utils/catalogBrowserUi";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { SeedClient } from "../utils/seedClient";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();

test("discover a new undated editor line over MCP", async ({ page }, info) => {
    const server = await CatalogBrowserServer.start(info);
    try {
        const title = `Outline discovery ${Date.now()}`;
        const projectId = SeedClient.stableIdFromTitle(title);
        const token = await TestHelpers.getTestAuthToken();
        const pageName = "Workspace";
        await server.request("seed", { token, projectId, title, pageName });
        await configureCatalogPage(page, server.port);
        await page.route("**/api/projects**", route => {
            const url = new URL(route.request().url());
            url.port = String(server.port);
            return route.continue({ url: url.href });
        });
        await TestHelpers.seedProjectAndNavigate(page, info, [], undefined, {
            projectName: title,
            pageName,
            skipSeed: true,
            ws: "force",
        });
        const line = page.locator(".outliner-item[data-item-id]", { hasText: "Catalog integration" }).first();
        await expect(line).toBeVisible();
        await line.locator(".item-content").first().click();
        await TestHelpers.waitForCursorVisible(page);
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await page.keyboard.type("Fresh outline");
        const added = page.locator(".outliner-item[data-item-id]", { hasText: "Fresh outline" }).last();
        await expect(added).toBeVisible();
        const id = await added.getAttribute("data-item-id");
        const call = (name: string, args = {}) =>
            server.request("mcp", { token, name, arguments: { projectId, ...args } });
        const [root] = (await call("list_pages")).items;
        expect(root).toMatchObject({ text: pageName, isPage: true });
        await expect.poll(async () => (await call("list_children", { parentId: root.id })).items).toMatchObject([
            { text: "Catalog integration" },
            { id, parentId: root.id, pageId: root.id, text: "Fresh outline" },
            { text: "", kind: "text", parentId: root.id },
        ]);
    } finally {
        await server.close();
    }
});
