/** @feature SQL-6308ab1e */
import { expect as playwrightExpect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";
registerCoverageHooks();
const expect = playwrightExpect.configure({ timeout: 15000 });

for (const kind of ["grid", "kanban", "calendar"]) {
    test(`replacing a writable ${kind} during refresh cannot restore the old write target`, async ({ page }, info) => {
        await TestHelpers.seedProjectAndNavigate(page, info, ["Source"]);
        await page.addScriptTag({ type: "module", url: "/src/tests/fixtures/select-refresh.mjs" });
        await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe));
        await page.evaluate(kind => (globalThis as any).refreshProbe.seed(kind, true, true), kind);
        const controls = page.getByTestId("select-refresh");
        const button = controls.getByRole("button", { name: "Refresh now" });
        await expect(controls.locator("time")).toBeVisible();
        const board = page.getByTestId("kanban-board");
        const calendar = page.getByTestId("calendar-view");
        const grid = page.getByTestId("yjs-table-view");
        if (kind === "grid") {
            await expect(grid.locator('td[data-col="text"] button')).toBeEnabled();
            await expect.poll(() => page.evaluate(() => (globalThis as any).refreshProbe.runs.length)).toBe(2);
        } else if (kind === "kanban") {
            await board.getByText("Source", { exact: true }).click();
            await expect(board.getByRole("textbox", { name: "Edit text" })).toBeVisible();
        } else {
            await expect(calendar.getByRole("button", { name: "Delete refresh-writable" })).toBeAttached();
        }
        await controls.getByRole("spinbutton").fill("10");
        await controls.getByText("Save interval").click();
        await page.evaluate(() => (globalThis as any).refreshProbe.hold = true);
        await button.click();
        await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe.release), undefined, {
            timeout: 10000,
        });
        await page.evaluate(kind => (globalThis as any).refreshProbe.replace(kind), kind);
        await expect(controls).toContainText("Auto refresh off");
        await expect(controls.locator("time")).toHaveCount(0);
        const writes = () => page.evaluate(() => (globalThis as any).refreshProbe.writes);
        const baseline = await writes();
        await page.evaluate(() => (globalThis as any).refreshProbe.release());
        const title = page.getByText(/^refresh-initial-/).first();
        await expect(title).toBeVisible();
        if (kind === "grid") {
            await expect(grid.locator('td[data-col="title"] button')).toBeDisabled();
        } else if (kind === "kanban") {
            await title.click();
            await expect(board.getByTestId("kanban-operation-message")).toHaveText(
                "This card is not currently writable.",
            );
            await expect(board.getByRole("textbox", { name: "Edit title" })).toHaveCount(0);
        } else {
            await expect(calendar.locator('[data-testid^="calendar-entry-delete-"]')).toHaveCount(0);
        }
        const old = await title.innerText();
        await button.click();
        await expect(page.getByText(old, { exact: true })).toHaveCount(0);
        await expect(title).toBeVisible();
        expect(await writes()).toBe(baseline);
        await expect(page.locator('.outliner-item[data-node-kind="text"]').filter({ hasText: "Source" })).toHaveCount(
            1,
        );
    });
}
