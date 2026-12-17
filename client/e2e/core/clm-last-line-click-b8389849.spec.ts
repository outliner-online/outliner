import "../utils/registerAfterEachSnapshot";
import { expect, test } from "@playwright/test";
import { CursorValidator } from "../utils/cursorValidation";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";
registerCoverageHooks();

test.describe("CLM-b8389849: Click outside text on the last line", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        const longText = "A".repeat(80);
        await TestHelpers.seedProjectAndNavigate(page, testInfo, [longText]);
        await TestHelpers.waitForOutlinerItems(page, 2, 30000); // Title + 1 seeded item

        // Additional wait for items to be fully rendered with data-item-id
        await page.waitForSelector(".outliner-item[data-item-id]", { timeout: 30000 }).catch(() => {
            console.log("Warning: Outliner items with data-item-id not found within timeout");
        });
    });

    test("Cursor appears at the end of the line when clicking outside text on the last line", async ({ page }) => {
        const longText = "A".repeat(80);

        // Take screenshot (at test start)
        await page.screenshot({ path: "client/test-results/CLM-0001-last-line-start.png" });

        // seeded item (Index 1)
        const itemId = await TestHelpers.getItemIdByIndex(page, 1);
        expect(itemId).not.toBeNull();

        // Get active item ID (Should match seeded item or we set it)
        await TestHelpers.setCursor(page, itemId!);

        // Wait for cursor to be visible
        const cursorVisible = await TestHelpers.waitForCursorVisible(page, 30000);
        console.log("Cursor visible for last line test:", cursorVisible);
        expect(cursorVisible).toBe(true);

        // Check if text is reflected
        // Get active item
        const activeItem = page.locator(`.outliner-item[data-item-id="${itemId}"]`);
        await expect(activeItem.locator(".item-text")).toContainText(longText);

        // .item-text fills the available width. Measure the glyphs instead of
        // clicking past the flex box, which can hit a different control.
        const point = await activeItem.locator(".item-text").evaluate(el => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const lines = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
            const last = lines.at(-1);
            if (!last) throw new Error("No rendered text on the last line");
            const right = el.getBoundingClientRect().right;
            if (right <= last.right) throw new Error("No space after the last glyph");
            return { x: (last.right + right) / 2, y: last.top + last.height / 2 };
        });
        await page.mouse.click(point.x, point.y);
        await expect(page.locator(".global-textarea")).toBeFocused();
        const caret = page.locator(".editor-overlay .cursor");
        await expect(caret).toBeVisible();
        await expect(caret).toHaveAttribute("data-offset", String(longText.length));

        const data = await CursorValidator.getCursorData(page);
        expect(data.cursorCount).toBe(1);
        expect(data.activeItemId).toBe(itemId);
        expect(data.cursors[0].offset).toBe(longText.length);
    });
});
