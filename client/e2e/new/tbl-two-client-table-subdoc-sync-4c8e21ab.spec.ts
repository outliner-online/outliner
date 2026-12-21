import { openInsert } from "../utils/pageCommands";
import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature FTR-53f59906
 *  Title   : Yjs + PGlite database tables
 *  Source  : docs/client-features/tbl-yjs-pglite-database-tables-53f59906.yaml
 */
import { type Locator } from "@playwright/test";
import { expect, test } from "../fixtures/grid-render-trace";
import { TestHelpers } from "../utils/testHelpers";

// Whether fill() itself already triggers the title cell's commit-on-blur is
// environment-dependent: in some environments the input is still there
// afterwards (needs Enter), in others it has already unmounted back to
// ".cell-value" (Enter would hang waiting for a now-detached element). Bound
// the Enter attempt and retry the whole click -> fill -> commit cycle a few
// times so a lost keystroke race doesn't fail the test outright.
async function editTitleCell(row: Locator, grid: Locator, value: string): Promise<void> {
    const committedCell = grid.locator('td[data-col="title"] .cell-value', { hasText: value });
    for (let attempt = 0; attempt < 3; attempt++) {
        await row.locator('td[data-col="title"] .cell-value').click();
        const input = row.locator('td[data-col="title"] textarea');
        await expect(input).toBeVisible({ timeout: 5000 });
        await input.fill(value);
        await input.press("Enter", { timeout: 3000 }).catch(e => console.warn("Promise rejected:", e));
        if (await committedCell.isVisible({ timeout: 5000 }).catch(() => false)) return;
    }
    await expect(committedCell).toBeVisible({ timeout: 15000 });
}

test.describe("FTR-53f59906: two-client collaboration on a table subdoc", () => {
    test(
        "a cell edit made by one client is visible to a second client on the same table",
        async ({ browser }, testInfo) => {
            test.setTimeout(240000);
            const projectName = `Table Sync Project ${Date.now()}`;
            const pageName = `table-sync-page-${Date.now()}`;

            const context1 = await browser.newContext();
            const page1 = await context1.newPage();
            await TestHelpers.seedProjectAndNavigate(
                page1,
                testInfo,
                ["Database table demo item"],
                undefined,
                { projectName, pageName, ws: "force" },
            );

            await page1.waitForFunction(
                () => (globalThis as any).__YJS_STORE__?.getIsConnected?.() === true,
                null,
                { timeout: 15000 },
            ).catch(() => console.log("page1 not connected yet, continuing"));

            // Create a table on page1 (blank preset: id, title, done).
            await expect(page1.locator(".outliner-item").first()).toBeVisible({ timeout: 10000 });
            await page1.locator(".outliner-item").first().click();
            await page1.waitForTimeout(300);
            await openInsert(page1);
            const addDatabaseBtn = page1.getByRole("button", { name: "Add Database", exact: true });
            await expect(addDatabaseBtn).toBeVisible({ timeout: 10000 });
            await addDatabaseBtn.click();
            const createPanel = page1.getByTestId("yjs-table-create-panel").first();
            await expect(createPanel).toBeVisible({ timeout: 10000 });
            await page1.getByTestId("yjs-table-preset-select").first().selectOption("blank");
            await page1.getByTestId("yjs-table-create").first().click();

            const view1 = page1.getByTestId("yjs-table-view").first();
            await expect(view1).toBeVisible({ timeout: 15000 });
            const grid1 = page1.getByTestId("yjs-table-grid").first();
            await expect(grid1.locator("th", { hasText: "title" })).toBeVisible({ timeout: 30000 });

            await page1.getByTestId("yjs-table-add-row").first().click();
            const row1 = grid1.locator("tbody tr").first();
            await expect(row1).toBeVisible({ timeout: 10000 });
            await page1.waitForTimeout(1000);

            await editTitleCell(row1, grid1, "Client A entry");

            // Second client joins the same page.
            const context2 = await browser.newContext({
                storageState: TestHelpers.createTestStorageState() as any,
            });
            const page2 = await context2.newPage();
            await page2.addInitScript(() => {
                localStorage.setItem("VITE_IS_TEST", "true");
                localStorage.setItem("VITE_USE_FIREBASE_EMULATOR", "true");
                (globalThis as any).__E2E__ = true;
            });
            await page2.goto(page1.url(), { waitUntil: "domcontentloaded" });

            await page2.waitForFunction(() => !!(globalThis as any).__USER_MANAGER__, { timeout: 10000 });
            await page2.evaluate(async () => {
                const mgr = (globalThis as any).__USER_MANAGER__;
                if (mgr?.loginWithEmailPassword) {
                    await mgr.loginWithEmailPassword("test@example.com", "password");
                }
            });
            await page2.waitForFunction(() => (globalThis as any).__YJS_STORE__?.getIsConnected?.() === true, null, {
                timeout: 30000,
            }).catch(async () => {
                await page2.reload();
                await TestHelpers.waitForAppReady(page2);
            });
            await TestHelpers.waitForPageData(page2, pageName, 45000);

            // The table subdoc syncs through its own room; the grid on page2
            // should converge on the row created by page1.
            const view2 = page2.getByTestId("yjs-table-view").first();
            await expect(view2).toBeVisible({ timeout: 45000 });
            const grid2 = page2.getByTestId("yjs-table-grid").first();
            await expect(
                grid2.locator('td[data-col="title"] .cell-value', { hasText: "Client A entry" }),
            ).toBeVisible({ timeout: 45000 });

            // Edit the row from page2 and confirm the change flows back to page1.
            const row2 = grid2.locator("tbody tr").first();
            await editTitleCell(row2, grid2, "Client B update");

            await expect(
                grid1.locator('td[data-col="title"] .cell-value', { hasText: "Client B update" }),
            ).toBeVisible({ timeout: 30000 });

            await context1.close();
            await context2.close();
        },
    );
});
