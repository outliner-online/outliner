import "../utils/registerAfterEachSnapshot";
import { expect } from "@playwright/test";
import { openReset, test } from "../utils/projectListFixture";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();

// FTR-784f295f: the /demo route has a button that manually triggers the
// 24h demo content reset.
test.describe("Demo manual reset button", () => {
    test("clicking the reset button shows confirmation, and confirming forces a reseed", async ({ page, isolated }) => {
        expect(isolated.port).toBeGreaterThan(0);
        // Collect console warnings during the test
        const warnings: string[] = [];
        page.on("console", (msg) => {
            if (msg.type() === "warning") {
                warnings.push(msg.text());
            }
        });

        await page.goto("/demo");

        const pageList = page.getByTestId("demo-page-list");
        await expect(pageList).toBeVisible({ timeout: 30000 });

        const dialog = await openReset(page);
        await expect(dialog).toContainText("erase all current edits for everyone sharing this demo");

        // 2. Click Cancel, should close dialog and NOT send request
        const cancelButton = page.getByRole("button", { name: "Cancel" });
        await cancelButton.click();
        await expect(dialog).toBeHidden();

        // 3. Click reset again, and this time confirm
        await openReset(page);
        await expect(dialog).toBeVisible();

        const confirmButton = page.getByRole("button", { name: "Reset", exact: true });
        const [response] = await Promise.all([
            page.waitForResponse(
                resp =>
                    resp.url().includes("/api/seed-demo") && resp.request().method() === "POST"
                    && resp.request().postDataJSON().force === true,
                {
                    timeout: 30000,
                },
            ),
            confirmButton.click(),
        ]);

        expect(response.ok()).toBe(true);

        const body = await response.json();
        expect(body.success).toBe(true);
        expect(body.reset).toBe(true);

        await expect(dialog).toBeHidden();
        await expect(page.getByTestId("demo-reset-done")).toBeVisible({ timeout: 15000 });

        // The reseeded demo content is still shown afterwards.
        await expect(pageList.getByText("Welcome", { exact: true }).first()).toBeVisible({ timeout: 15000 });
        await expect(pageList.getByText("Formatting", { exact: true }).first()).toBeVisible({ timeout: 15000 });

        // Ensure we do not flood the console with opaque AppSchema warnings during reset
        const appSchemaWarnings = warnings.filter(w =>
            w.includes("Silenced schema error") || w.includes("Silenced error")
        );
        expect(
            appSchemaWarnings.length,
            `Found ${appSchemaWarnings.length} AppSchema warnings during reset, expected 0. Samples: ${
                appSchemaWarnings.slice(0, 3).join(", ")
            }`,
        ).toBe(0);
    });

    test("clicking reset clears visitor-created grids and restores template grids", async ({ page, isolated }) => {
        expect(isolated.port).toBeGreaterThan(0);
        await page.goto("/demo");

        const pageList = page.getByTestId("demo-page-list");
        await expect(pageList).toBeVisible({ timeout: 30000 });

        const demoGridId = "demo-table-sales-grid";

        const templateQuery = "SELECT id, month, revenue FROM sales ORDER BY id";
        const gridState = () =>
            page.evaluate(id => {
                const grids = (globalThis as any).generalStore.project.ydoc.getMap("yjsGrids");
                return { visitor: grids.has("visitor-grid-1"), query: grids.get(id)?.get("query") };
            }, demoGridId);
        const original = { visitor: false, query: templateQuery };
        await expect.poll(gridState).toEqual(original);
        await page.evaluate(id => {
            const grids = (globalThis as any).generalStore.project.ydoc.getMap("yjsGrids");
            const visitorGrid = new grids.constructor();
            grids.set("visitor-grid-1", visitorGrid);
            visitorGrid.set("query", "SELECT * FROM sales");
            grids.get(id).set("query", "SELECT month FROM sales");
        }, demoGridId);
        await expect.poll(gridState).toEqual({ visitor: true, query: "SELECT month FROM sales" });

        // Trigger manual reset
        await openReset(page);

        const confirmButton = page.getByRole("button", { name: "Reset", exact: true });
        const [response] = await Promise.all([
            page.waitForResponse(
                resp =>
                    resp.url().includes("/api/seed-demo") && resp.request().method() === "POST"
                    && resp.request().postDataJSON().force === true,
                {
                    timeout: 30000,
                },
            ),
            confirmButton.click(),
        ]);

        expect(response.ok()).toBe(true);

        const body = await response.json();
        expect(body.success).toBe(true);
        expect(body.reset).toBe(true);

        const dialog = page.getByRole("alertdialog");
        await expect(dialog).toBeHidden();
        await expect(page.getByTestId("demo-reset-done")).toBeVisible({ timeout: 15000 });

        await expect(pageList).toBeVisible();
        await expect.poll(gridState).toEqual(original);
    });
});
