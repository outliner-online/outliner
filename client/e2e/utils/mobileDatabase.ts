import { expect, type Page } from "@playwright/test";

/** Open a new Grid placement through the phone's database navigation. */
export async function openMobileDatabasePanel(page: Page) {
    await page.getByRole("button", { name: "Show sidebar" }).tap();
    const sidebar = page.getByRole("complementary", { name: "Main Sidebar" });
    const add = sidebar.getByRole("button", { name: "Add Database", exact: true });
    await expect(add).toBeVisible({ timeout: 10_000 });
    await add.tap();
    await expect(sidebar).toBeHidden();
    const panel = page.getByTestId("yjs-table-create-panel");
    await expect(panel).toBeVisible({ timeout: 10_000 });
    return panel;
}
