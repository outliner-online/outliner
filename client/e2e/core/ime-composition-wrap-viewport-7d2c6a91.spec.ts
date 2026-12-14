import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, nativeSelectionGeometry, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.use({ viewport: { width: 420, height: 500 } });

test("nested item uses its full text width and follows native input without horizontal page growth",
    async ({ page }, testInfo) => {
        const text = "日本語の入力";
        const fillers = Array.from({ length: 12 }, (_, index) => `Earlier item ${index}`);
        // A following item isolates wrapping from the normal blank-row append when editing the last item.
        await TestHelpers.seedProjectAndNavigate(page, testInfo, [...fillers, "Parent", "Child", text, "After item"]);
        await activateItemByText(page, "Child");
        await page.keyboard.press("Tab");
        const id = await activateItemByText(page, text);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await page.keyboard.press("End");
        const originalTexts = await canonicalTexts(page);
        const parentLeft = await page.locator(".item-text").filter({ hasText: /^Parent$/ }).evaluate(el =>
            el.getBoundingClientRect().left
        );
        const session = await nativeIme(page);
        const reading = "画面の右端で入力しても続きの文字は次の行に表示されます".repeat(12);
        await session.compose(reading);
        await expect.poll(() => itemText(page, id)).toBe(text + reading);
        const layout = await readWrappedComposition(page, id);
        expectWrappedComposition(layout);
        expect(layout.body.left).toBeGreaterThan(parentLeft);
        expect(layout.rows.length).toBeGreaterThan(6);
        for (const row of layout.rows.slice(1, -1)) {
            expect(Math.abs(row.left - layout.body.left)).toBeLessThanOrEqual(1);
            expect(row.right - row.left).toBeGreaterThan(layout.body.width * 0.85);
        }
        await expect.poll(async () => {
            const caret = await nativeSelectionGeometry(page);
            return caret.top >= caret.visibleTop && caret.bottom <= caret.visibleBottom;
        }).toBe(true);
        // Smaller CSS viewports exercise the width reduction also caused by browser zoom.
        await page.setViewportSize({ width: 340, height: 500 });
        await expect.poll(async () => (await readWrappedComposition(page, id)).native.width)
            .toBeLessThan(layout.native.width);
        expectWrappedComposition(await readWrappedComposition(page, id));
        await session.commit(reading);
        await expect.poll(() => itemText(page, id)).toBe(text + reading);
        const stored = await canonicalTexts(page);
        expect(stored.length).toBe(originalTexts.length);
        expect(stored).toContain(text + reading);
        expect(stored.every(value => !value.includes("\n"))).toBe(true);
        const ordinaryControl = await page.evaluate(() => {
            const probe = document.createElement("textarea");
            probe.style.width = "60px";
            probe.value = "ordinary controls keep their normal soft wrapping";
            document.body.appendChild(probe);
            const wraps = probe.scrollHeight > probe.clientHeight && probe.scrollWidth <= probe.clientWidth;
            probe.remove();
            return wraps;
        });
        expect(ordinaryControl).toBe(true);
    });
