import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();

test.use({ viewport: { width: 1280, height: 800 } });
for (const route of ["project", "demo"]) {
    test(route + " desktop title and first line", async ({ page }, info) => {
        test.setTimeout(120000);
        if (route === "demo") await page.goto("/demo/Formatting");
        else await TestHelpers.seedProjectAndNavigate(page, info, ["First body line"]);
        const title = page.locator(".outliner-item.page-title").first();
        const body = page.locator("#outliner-tree .outliner-item").first();
        await expect(body).toBeVisible({ timeout: 45000 });
        // Source revision at 1280×800, with the same populated pages.
        const [oldTitle, oldBody] = route === "demo" ? [247, 346] : [395, 494];
        const top = async (el: typeof title) => el.evaluate(node => node.getBoundingClientRect().top);
        expect(await top(title)).toBeLessThan(oldTitle - 75);
        expect(await top(body)).toBeLessThan(oldBody - 75);
        await expect(page.locator(".outliner > .toolbar")).toHaveCount(0);
        const insert = page.getByRole("button", { name: "+ Insert" });
        const tools = page.getByRole("button", { name: "Page actions", exact: true });
        const find = page.getByRole("button", { name: "Find and Replace", exact: true });
        for (const control of [insert, find, tools]) {
            await expect(control).toBeVisible();
            expect(Math.abs(await top(control) - await top(title))).toBeLessThan(32);
        }
        const header = page.getByTestId("main-toolbar");
        await expect(header.getByRole("combobox", { name: "Search pages" })).toBeVisible();
        await expect(header.locator(".login-status-indicator").first()).toBeVisible();
        await expect(header.getByTestId("toolbar-project-name")).toBeVisible();
        if (route === "project") {
            await header.getByTestId("login-status-indicator").click();
            await expect(page.getByTestId("user-menu")).toBeVisible();
            await header.getByTestId("login-status-indicator").click();
        }
        const databases = header.getByRole("button", { name: "Toggle Databases Sidebar", exact: true });
        await databases.click();
        await expect(databases).toHaveAttribute("aria-expanded", "true");
        await expect(page.locator(".main-content.with-database-sidebar")).toBeVisible();
        await databases.click();
        await find.click();
        await expect(page.getByTestId("search-panel")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("search-panel")).toBeHidden();
        await insert.click();
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Add Image" }).click();
        expect((await chooser).isMultiple()).toBe(true);
        await tools.click();
        await expect(page.getByRole("link", { name: "Schedule", exact: true })).toHaveCount(route === "demo" ? 0 : 1);
        await expect(page.getByTestId("graph-view-button")).toHaveAttribute("href", /\/-\/graph$/);
        await page.getByRole("button", { name: "Keyboard Shortcuts" }).click();
        await expect(page.getByRole("dialog", { name: /Keyboard/ })).toBeVisible();
        await page.getByRole("button", { name: "Close", exact: true }).click();
        const rows = page.locator("#outliner-tree .outliner-item");
        const count = await rows.count();
        const undo = header.getByTestId("toolbar-undo"), redo = header.getByTestId("toolbar-redo");
        const position = () => Promise.all([undo.boundingBox(), redo.boundingBox()]);
        const before = await position();
        expect(before[1]!.x - before[0]!.x).toBeLessThanOrEqual(44);
        await insert.click();
        await page.getByTestId("add-item-button").click();
        await expect(rows).toHaveCount(count + 1);
        await expect(undo).toBeEnabled();
        expect(await position()).toEqual(before);
        await undo.click();
        await expect(rows).toHaveCount(count);
        await expect(redo).toBeEnabled();
        expect(await position()).toEqual(before);
        await body.locator(".item-text").first().click();
        await insert.click();
        const commands = page.getByRole("group", { name: "Page commands" });
        await commands.getByRole("button", { name: "Add Database", exact: true }).click();
        await expect(page.getByTestId("yjs-table-create-panel").first()).toBeVisible();
        await undo.click();
        await expect(page.getByTestId("yjs-table-create-panel")).toHaveCount(0);
        await tools.click();
        await page.getByRole("link", { name: "History / Diff" }).click();
        await expect(page).toHaveURL(/\/diff$/);
    });
}
