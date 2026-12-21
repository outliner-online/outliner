import { openInsert } from "../utils/pageCommands";
import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature FTR-53f59906
 *  Title   : Yjs + PGlite database tables
 *  Source  : docs/client-features/tbl-yjs-pglite-database-tables-53f59906.yaml
 */
import { expect, test } from "../fixtures/grid-render-trace";
import { TestHelpers } from "../utils/testHelpers";

test.describe("FTR-53f59906: chart view toggle", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        test.setTimeout(120000);
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["Database table demo item"]);
    });

    test("toggling the Chart view renders a chart once rows exist, and hides it when toggled off", async ({ page }) => {
        await expect(page.locator(".outliner-item").first()).toBeVisible({ timeout: 10000 });
        await page.locator(".outliner-item").first().click();
        await page.waitForTimeout(300);

        await openInsert(page);
        const addDatabaseBtn = page.getByRole("button", { name: "Add Database", exact: true });
        await expect(addDatabaseBtn).toBeVisible({ timeout: 10000 });
        await addDatabaseBtn.click();

        const createPanel = page.getByTestId("yjs-table-create-panel").first();
        await expect(createPanel).toBeVisible({ timeout: 10000 });
        await page.getByTestId("yjs-table-preset-select").first().selectOption("tasks");
        await page.getByTestId("yjs-table-create").first().click();

        const view = page.getByTestId("yjs-table-view").first();
        await expect(view).toBeVisible({ timeout: 15000 });
        const grid = page.getByTestId("yjs-table-grid").first();
        await expect(grid.locator("th", { hasText: "title" })).toBeVisible({ timeout: 30000 });

        // Add a row. The default preset values (status/priority selects)
        // are enough for the chart to have data -- avoid editing a text/
        // number cell here, since committing those via blur is flaky under
        // load (the debounced Yjs -> PGlite re-query can re-render the cell
        // out from under an in-flight edit).
        await page.getByTestId("yjs-table-add-row").first().click();
        const row = grid.locator("tbody tr").first();
        await expect(row).toBeVisible({ timeout: 10000 });
        await page.waitForTimeout(1000);

        // The chart panel is not mounted until the toggle is clicked.
        await expect(page.getByTestId("yjs-table-chart")).toHaveCount(0);

        await page.getByTestId("yjs-table-toggle-chart").first().click();
        const chart = page.getByTestId("yjs-table-chart").first();
        await expect(chart).toBeVisible({ timeout: 10000 });
        await expect(chart.locator(".no-data")).toHaveCount(0, { timeout: 10000 });
        await expect(chart.locator("canvas")).toBeVisible({ timeout: 10000 });

        // Toggling off unmounts the chart panel again.
        await page.getByTestId("yjs-table-toggle-chart").first().click();
        await expect(page.getByTestId("yjs-table-chart")).toHaveCount(0);
    });
});
