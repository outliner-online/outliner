import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-0005
 *  Title   : Auto-scroll follows the native cursor position during IME composition
 *  Source  : docs/client-features.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, nativeSelectionGeometry, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.describe("IME-0005: Auto-scroll follows composition cursor", () => {
    test("scrolls to keep the newest composed character visible when composition wraps to a new line",
        async ({ page }, testInfo) => {
            test.setTimeout(90000);
            await page.setViewportSize({ width: 375, height: 600 });
            const original = "Scroll target";
            const lines = [...Array.from({ length: 20 }, (_, i) => `Item ${i + 1}`), original];
            await TestHelpers.seedProjectAndNavigate(page, testInfo, lines);
            const id = await activateItemByText(page, original);
            await page.keyboard.press("End");
            const scrollAfterFocus = await page.evaluate(() => scrollY);
            const input = page.locator("textarea.global-textarea");
            const session = await nativeIme(page);

            // Real browser composition updates the native value and native caret.
            // CDP verifies editor behavior, not an operating-system candidate popup.
            const syllables = "あいうえおかきくけこさしすせそたちつてと".repeat(2);
            let composed = "";
            for (let i = 0; i < 20; i++) {
                composed += syllables;
                await session.compose(composed);
                await expect(input).toHaveValue(original + composed);
                await expect.poll(() => itemText(page, id)).toBe(original + composed);
            }

            const layout = await readWrappedComposition(page, id);
            expectWrappedComposition(layout);
            expect(layout.rows.length * layout.rowHeight).toBeGreaterThan(layout.viewportHeight);
            expect(layout.selection).toEqual([original.length + composed.length, original.length + composed.length]);
            await expect.poll(async () => {
                const caret = await nativeSelectionGeometry(page);
                return {
                    offset: caret.offset,
                    belowHeader: caret.top >= caret.visibleTop,
                    aboveViewportBottom: caret.bottom <= caret.visibleBottom,
                };
            }).toEqual({
                offset: original.length + composed.length,
                belowHeader: true,
                aboveViewportBottom: true,
            });
            expect(await page.evaluate(() => scrollY)).toBeGreaterThan(scrollAfterFocus);
            await session.commit(composed);
            await expect.poll(() => itemText(page, id)).toBe(original + composed);
            await expect.poll(() => canonicalTexts(page)).toContain(original + composed);
        });
});
