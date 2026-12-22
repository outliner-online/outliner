import "../utils/registerAfterEachSnapshot";
import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";
registerCoverageHooks();

test.beforeEach(async ({ page }, testInfo) => {
    test.setTimeout(90000);
    await TestHelpers.seedProjectAndNavigate(page, testInfo);
});

test("Title + Insert → Add Database inserts a Database (table) component", async ({ page }) => {
    // Wait for the outliner items to load
    await expect(page.locator(".outliner-item").first()).toBeVisible({ timeout: 10000 });

    // Click the first item to focus it
    await page.locator(".outliner-item").first().click();

    // Type a key to ensure the global textarea catches the focus
    await page.keyboard.type("setup");
    await page.waitForTimeout(500);

    await page.getByRole("button", { name: "+ Insert" }).click();
    const commands = page.getByRole("group", { name: "Page commands" });
    const addDatabaseBtn = commands.getByRole("button", { name: "Add Database", exact: true });
    await expect(addDatabaseBtn).toBeVisible({ timeout: 10000 });
    await addDatabaseBtn.click();

    // Check for the inserted database table block (create panel shows first)
    const tableBlock = page.getByTestId("yjs-table-block").first();
    await expect(tableBlock).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("yjs-table-create-panel").first()).toBeVisible({ timeout: 10000 });
});
