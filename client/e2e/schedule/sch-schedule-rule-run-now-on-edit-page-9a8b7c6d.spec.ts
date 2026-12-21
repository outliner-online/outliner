import { openInsert } from "../utils/pageCommands";
/** @feature TBL-3950a1b2 */
import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
import { expect, test } from "@playwright/test";
import { SqlEditorHelper } from "../utils/sqlEditorHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.describe("Schedule Rule Run Now on Edit Page", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["Test Table Item"], undefined, {
            projectName: "Test Project Name",
        });
        await TestHelpers.waitForOutlinerItems(page, 1);
    });

    test("should allow running a schedule rule immediately from the edit page", async ({ page }) => {
        const item = page.locator(".outliner-item").last();
        await item.locator(".item-content").click({ force: true });

        await openInsert(page);
        const addDatabaseBtn = page.locator(".add-database-btn").first();
        await expect(addDatabaseBtn).toBeVisible({ timeout: 10000 });
        await addDatabaseBtn.click();

        const tableBlock = page.locator("[data-testid='yjs-table-block']").first();
        await expect(tableBlock).toBeVisible();

        await page.waitForSelector("[data-testid='yjs-table-create-panel']");
        await page.click("[data-testid='yjs-table-create']");
        await expect(tableBlock.locator("[data-testid='yjs-table-toggle-grid']")).toBeVisible();

        // Open the sidebar
        const showBtn = page.locator('button[aria-label="Show sidebar"]');
        if (await showBtn.isVisible().catch(() => false)) {
            await showBtn.click();
        }
        const sidebar = page.locator('aside.sidebar[aria-label="Main Sidebar"]');
        await expect(sidebar).toBeVisible({ timeout: 10000 });

        // Click + to add new scheduled SQL rule
        await sidebar.locator('button[aria-label="Add new scheduled SQL"]').click();

        // Wait for navigation to the edit page
        await expect(page).toHaveURL(/\/-\/schedules\/[^/]+$/, { timeout: 15000 });
        await expect(page.getByRole("heading", { name: "Edit Scheduled SQL" })).toBeVisible({ timeout: 15000 });

        // Assert Run now precedes Delete in DOM
        const runNowBtn = page.locator("[data-testid='run-now-schedule']");
        const deleteBtn = page.locator("[data-testid='delete-schedule']");
        await expect(runNowBtn).toBeVisible();
        await expect(deleteBtn).toBeVisible();
        // Check order in the parent container
        const buttons = page.locator(".flex.space-x-2 button");
        await expect(buttons.nth(0)).toHaveAttribute("data-testid", "run-now-schedule");
        await expect(buttons.nth(1)).toHaveAttribute("data-testid", "delete-schedule");

        // Set dtstart far into the future so the backend scheduler doesn't run it and cause flaky errors
        const dtstartInput = page.locator("#dtstart-input");
        await expect(dtstartInput).toBeVisible();
        await dtstartInput.fill("2030-01-01T00:00");

        // Fill SQL
        const sqlEditor = SqlEditorHelper.byTestId(page, "schedule-sql-editor");
        await sqlEditor.fillAndCommit(
            page,
            "INSERT INTO {{table}} (title, id) VALUES ('run-now test', gen_random_uuid()) RETURNING *;",
        );
        await page.waitForTimeout(500);

        // Save
        const saveBtn = page.locator("button:has-text('Save')");
        await saveBtn.click();

        // Assert we stay on the page after saving
        await expect(page).toHaveURL(/\/-\/schedules\/[^/]+$/);

        // Verify "Saved" visual indication
        await expect(page.locator("button:has-text('Saved')")).toBeVisible({ timeout: 5000 });
        await expect(page.locator("button:has-text('Save')").first()).toBeVisible({ timeout: 5000 });

        await expect(runNowBtn).toBeVisible({ timeout: 15000 });

        // Mock the run-now endpoint to prevent flakey db execution from holding up UI tests, just like the core sch-schedule-rule-run-now-3a4b5c6d.spec.ts does. We assert the reachable states.
        await page.route("**/api/schedules/run-now", async route => {
            const req = route.request();
            const body = req.postDataJSON();
            expect(body.projectId).not.toBe("Test Project Name");
            expect(body.projectId).toMatch(/^p[a-f0-9]+$/);
            setTimeout(async () => {
                const json = { ok: true };
                await route.fulfill({ json });
            }, 500);
        });

        await runNowBtn.click();

        // Assert Running... state
        await expect(runNowBtn).toHaveText("Running…", { timeout: 5000 });
        await expect(runNowBtn).toBeDisabled();

        // Assert it restores
        await expect(runNowBtn).toHaveText("Run now", { timeout: 15000 });
        await expect(runNowBtn).toBeEnabled();
        await expect(page.locator(".bg-red-50.border-red-100")).toHaveCount(0);
    });

    test("should display error on invalid SQL", async ({ page }) => {
        const item = page.locator(".outliner-item").last();
        await item.locator(".item-content").click({ force: true });

        await openInsert(page);
        const addDatabaseBtn = page.locator(".add-database-btn").first();
        await expect(addDatabaseBtn).toBeVisible({ timeout: 10000 });
        await addDatabaseBtn.click();

        const tableBlock = page.locator("[data-testid='yjs-table-block']").first();
        await expect(tableBlock).toBeVisible();

        await page.waitForSelector("[data-testid='yjs-table-create-panel']");
        await page.click("[data-testid='yjs-table-create']");
        await expect(tableBlock.locator("[data-testid='yjs-table-toggle-grid']")).toBeVisible();

        // Open the sidebar
        const showBtn = page.locator('button[aria-label="Show sidebar"]');
        if (await showBtn.isVisible().catch(() => false)) {
            await showBtn.click();
        }
        const sidebar = page.locator('aside.sidebar[aria-label="Main Sidebar"]');
        await expect(sidebar).toBeVisible({ timeout: 10000 });

        // Click + to add new scheduled SQL rule
        await sidebar.locator('button[aria-label="Add new scheduled SQL"]').click();

        // Wait for navigation to the edit page
        await expect(page).toHaveURL(/\/-\/schedules\/[^/]+$/, { timeout: 15000 });

        // Fill SQL with INVALID syntax
        const sqlEditor = SqlEditorHelper.byTestId(page, "schedule-sql-editor");
        await sqlEditor.fillAndCommit(page, "INSERT INTO");
        await page.waitForTimeout(500);

        // Save
        const saveBtn = page.locator("button:has-text('Save')");
        await saveBtn.click();

        // Admission refuses the malformed statement before changing the saved rule.
        await expect(page).toHaveURL(/\/-\/schedules\/[^/]+$/);
        const errorBox = page.locator(".bg-red-50", { hasText: "syntax error" });
        await expect(errorBox).toBeVisible({ timeout: 15000 });
    });
});
