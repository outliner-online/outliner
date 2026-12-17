import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature ALS-0001
 *  Title   : Alias picker keyboard navigation
 *  Source  : docs/client-features.yaml
 */
import { expect, test } from "../fixtures/console-forward";
import { CursorValidator } from "../utils/cursorValidation";
import { TestHelpers } from "../utils/testHelpers";

test.describe("ALS-0001: Alias picker keyboard navigation", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        // Increase timeout for test setup
        test.setTimeout(120000);

        await TestHelpers.seedProjectAndNavigate(page, testInfo, [
            "First line: Test",
            "Second line: Yjs reflection",
            "Third line: Order check",
        ]);
        // Wait for outliner items to be visible with increased timeout
        // Wait for 4 items (page header + 3 seeded lines)
        await TestHelpers.waitForOutlinerItems(page, 4, 45000);

        // Index zero is the page title. Typing /alias there renames the page
        // and can navigate away while the picker is open.
        await page.locator(".item-text").filter({ hasText: "First line: Test" }).click();
        await expect(page.locator(".global-textarea")).toBeFocused();
        await page.keyboard.press("End");
        await page.keyboard.type("/alias");
        await page.keyboard.press("Enter");
        const picker = page.locator(".alias-picker").first();
        await expect(picker).toBeVisible();
        await picker.getByRole("combobox").click();
        await expect(picker.getByRole("combobox")).toBeFocused();
        await expect(page.locator(".editor-overlay .cursor")).toHaveCount(0);
    });

    test("navigate alias picker with keyboard", async ({ page }) => {
        const picker = page.locator(".alias-picker").first();
        const aliasId = (await CursorValidator.getCursorData(page)).activeItemId;
        if (!aliasId) throw new Error("No active alias item");
        const options = picker.locator("li button");
        await expect(options.nth(1)).toBeVisible();
        const selected = picker.locator("li.selected button");
        await expect(selected).toHaveCount(1);
        const first = await options.first().getAttribute("data-id");
        const second = await options.nth(1).getAttribute("data-id");
        if (!first || !second) throw new Error("Missing alias option ID");
        expect(first).not.toBe(second);
        expect(first).not.toBe(aliasId);
        await expect(selected).toHaveAttribute("data-id", first);

        await page.keyboard.press("ArrowDown");
        await expect(selected).toHaveAttribute("data-id", second);
        await page.keyboard.press("ArrowUp");
        await expect(selected).toHaveAttribute("data-id", first);
        await page.keyboard.press("Enter");
        await expect(picker).toBeHidden();

        const alias = page.locator(`.outliner-item[data-item-id="${aliasId}"]`);
        await expect(alias).toBeVisible();
        await expect(alias).toHaveAttribute("data-alias-target-id", first);
        await expect(alias.locator(".alias-path")).toBeVisible();
    });

    test("escape key closes alias picker", async ({ page }) => {
        await page.keyboard.press("Escape");
        await expect(page.locator(".alias-picker").first()).toBeHidden({ timeout: 3000 });
    });
});
