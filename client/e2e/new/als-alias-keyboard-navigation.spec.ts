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
    const source = "Alias source";
    const lines = ["First target", "Second target", source];
    let pageName: string;
    let seededIds: string[];

    test.beforeEach(async ({ page }, testInfo) => {
        test.setTimeout(120000);

        ({ pageName } = await TestHelpers.seedProjectAndNavigate(page, testInfo, lines));
        await TestHelpers.waitForOutlinerItems(page, 4, 45000);

        // Resolve the IDs from seeded body rows, independently of picker order.
        const row = (name: string) => page.getByRole("treeitem", { name, exact: true });
        seededIds = await Promise.all(lines.map(async name => {
            const id = await row(name).getAttribute("data-item-id");
            if (!id) throw new Error(`Missing seeded item ID for ${name}`);
            return id;
        }));
        await row(source).locator(".item-text").click();
        await expect(page.locator(".global-textarea")).toBeFocused();
        await page.keyboard.press("End");
        await page.keyboard.type("/alias");
        await page.keyboard.press("Enter");
        const picker = page.locator(".alias-picker");
        await expect(picker).toHaveCount(1);
        await expect(picker).toBeVisible();
        const input = picker.getByRole("combobox", { name: "Filter aliases" });
        await expect(input).toBeVisible();
        await input.click();
        await expect(input).toBeFocused();
        await expect(page.locator(".editor-overlay .cursor")).toHaveCount(0);
    });

    test("navigate alias picker with keyboard", async ({ page }) => {
        const picker = page.locator(".alias-picker");
        const aliasId = (await CursorValidator.getCursorData(page)).activeItemId;
        if (!aliasId) throw new Error("No active alias item");
        const options = picker.locator("li button");
        await expect(options.nth(1)).toBeVisible();
        const selected = picker.locator("li.selected button");
        await expect(selected).toHaveCount(1);
        await expect(selected).toBeVisible();
        await expect(picker.locator("li.selected")).toHaveAttribute("aria-selected", "true");
        // /alias inserts a new sibling. Only that new item is excluded.
        const [first, second] = seededIds;
        expect(first).not.toBe(second);
        expect(seededIds).not.toContain(aliasId);
        await expect(picker.locator(`button[data-id="${aliasId}"]`)).toHaveCount(0);
        const paths = lines.map(line => `${pageName}/${line}`);
        // Other page items can also be offered. Check each seeded path by its row ID.
        for (const [index, id] of seededIds.entries()) {
            await expect(picker.locator(`li button[data-id="${id}"]`)).toHaveText(paths[index]);
        }
        await expect(options.first()).toHaveAttribute("data-id", first);
        await expect(options.nth(1)).toHaveAttribute("data-id", second);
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
        await expect(alias.locator(".alias-path")).toHaveText(paths[0]);
    });

    test("escape key closes alias picker", async ({ page }) => {
        await page.keyboard.press("Escape");
        await expect(page.locator(".alias-picker")).toBeHidden({ timeout: 3000 });
    });
});
