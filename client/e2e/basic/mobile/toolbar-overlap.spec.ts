import { expect, test } from "@playwright/test";
import { openInsert } from "../../utils/pageCommands";
import { registerCoverageHooks } from "../../utils/registerCoverageHooks";
import { TestHelpers } from "../../utils/testHelpers";

registerCoverageHooks();
test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test("MOB-0003 phone header truncates the location between menu and search and sidebar opens account and databases",
    async ({ page }, info) => {
        await TestHelpers.seedProjectAndNavigate(page, info, ["First body line"]);
        const menu = page.locator(".sidebar-toggle");
        const project = page.getByTestId("toolbar-project-name");
        const search = page.getByTestId("search-pages-input");
        await expect(project).toBeVisible();
        for (const width of [320, 390, 430]) {
            await page.setViewportSize({ width, height: 844 });
            const [a, b, c] = await Promise.all([menu, project, search].map(el => el.boundingBox()));
            expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x);
            expect(b!.x + b!.width).toBeLessThanOrEqual(c!.x);
            expect(c!.x + c!.width).toBeLessThanOrEqual(width);
            expect(Math.abs(a!.y - b!.y)).toBeLessThan(3);
            expect(Math.abs(a!.y - c!.y)).toBeLessThan(3);
            expect(await project.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
            await expect(project).toHaveCSS("text-overflow", "ellipsis");
        }
        await menu.tap();
        const sidebar = page.locator('[aria-label="Main Sidebar"]');
        await sidebar.getByTestId("login-status-indicator").tap();
        await expect(sidebar.getByTestId("user-menu-signout")).toBeVisible();
        await sidebar.getByTestId("login-status-indicator").tap();
        await sidebar.getByText("Databases", { exact: true }).tap();
        await expect(page.locator('[aria-label="Database Sidebar"]')).toBeVisible();
        await page.getByLabel("Close Database Sidebar").tap();
        await expect(search).toBeVisible();
        await menu.tap();
        await sidebar.getByText("Add Database", { exact: true }).tap();
        await expect(sidebar).toBeHidden();
        await expect(page.getByTestId("yjs-table-create-panel")).toBeVisible({ timeout: 10000 });
    });

test("MOB-0003 page sheet opens shortcuts, inserts items and images, searches and navigates to history",
    async ({ page }, info) => {
        await TestHelpers.seedProjectAndNavigate(page, info, ["First body line"]);
        const trigger = page.getByRole("button", { name: "Page actions" });
        const sheet = page.locator(".actions:popover-open");
        await trigger.tap();
        await sheet.getByText("Keyboard Shortcuts").tap();
        await expect(page.getByRole("dialog")).toBeVisible();
        await page.getByRole("button", { name: "Close", exact: true }).tap();
        await trigger.tap();
        const rows = page.locator(".outliner-item");
        const count = await rows.count();
        await sheet.getByTestId("add-item-button").tap();
        await expect(rows).toHaveCount(count + 1);
        await trigger.tap();
        const chooser = page.waitForEvent("filechooser");
        await sheet.getByTitle("Add Image").tap();
        expect((await chooser).isMultiple()).toBe(true);
        await trigger.tap();
        await expect(page.getByTestId("search-toggle-button")).toHaveCount(1);
        await sheet.getByText("Find and Replace").tap();
        await expect(page.getByTestId("replace-input")).toBeVisible();
        await page.getByLabel("Close Search Panel").tap();
        await trigger.tap();
        await sheet.getByText("History / Diff").tap();
        await expect(page).toHaveURL(/\/diff/);
    });

test("MOB-0003 Tasks and Habits shows notice and first line above fold and exposes editing and graph", async ({ page }) => {
    await page.goto("/demo/Tasks%20and%20Habits");
    const first = page.locator(".item-text").filter({ hasText: "Inline checkboxes can also" });
    await expect(first).toBeVisible({ timeout: 30000 });
    const notice = page.getByText("This is a public, collaborative demo space.", { exact: false });
    await expect(notice).toBeInViewport({ ratio: 1 });
    expect((await first.boundingBox())!.y).toBeLessThan(422);
    await expect(page.getByTestId("mobile-action-toolbar")).toBeHidden();
    await page.locator(".item-text").filter({ hasText: "On a phone, tap this line" }).tap();
    await page.getByTestId("mobile-action-toolbar").getByTitle("Add", { exact: true }).tap();
    await page.getByText("Cancel", { exact: true }).tap();
    await page.getByLabel("Page actions", { exact: true }).tap();
    await expect(page.getByTestId("search-toggle-button")).toHaveCount(1);
    await page.getByTestId("graph-view-button").tap();
    await expect(page).toHaveURL(/graph/);
});

test("MOB-0003 desktop retains toolbar, page controls and sidebar navigation", async ({ page }, info) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await TestHelpers.seedProjectAndNavigate(page, info, ["Desktop line"]);
    await expect(page.getByTestId("toolbar-undo")).toBeVisible();
    await expect(page.getByTestId("toolbar-redo")).toBeVisible();
    await openInsert(page);
    await page.getByTestId("add-item-button").click();
    await expect(page.locator(".outliner-item")).toHaveCount(3);
    await page.getByTestId("toolbar-undo").click();
    await expect(page.locator(".outliner-item")).toHaveCount(2);
    await page.getByTestId("toolbar-redo").click();
    await expect(page.locator(".outliner-item")).toHaveCount(3);
    await page.getByTestId("search-toggle-button").click();
    await expect(page.getByTestId("search-panel")).toBeVisible();
    await page.getByLabel("Close Search Panel").click();
    await page.getByLabel("Toggle Databases Sidebar").click();
    await expect(page.locator('[aria-label="Database Sidebar"]')).toBeVisible();
    await expect(page.getByTestId("mobile-action-toolbar")).toBeHidden();
});
