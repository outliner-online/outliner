import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature FMT-9a6d2b31 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts } from "../utils/imeProxyHelpers";
import { TestHelpers } from "../utils/testHelpers";

test("indented raw quote syntax wraps across the full text region without extra quote spacing",
    async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 420, height: 700 });
        const raw = "> [[Mixed日本語]] [/ italic] " + "続きの文章を入力します".repeat(12);
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["Parent", "Child", raw, "Other item"]);
        const text = page.locator(".item-text").filter({ hasText: "Mixed日本語" }).last();
        const quoteBefore = await text.locator("blockquote").evaluate(element => ({
            padding: getComputedStyle(element).paddingLeft,
            border: getComputedStyle(element).borderLeftWidth,
            fontStyle: getComputedStyle(element).fontStyle,
        }));
        await activateItemByText(page, "Child");
        await page.keyboard.press("Tab");
        const itemId = await activateItemByText(page, "Mixed日本語");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await expect(text).toHaveText(raw);
        const geometry = await text.evaluate(element => {
            const bounds = element.getBoundingClientRect();
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            const rows = new Map<number, { left: number; right: number; }>();
            let outside = 0;
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                for (let index = 0; index < (node.textContent?.length ?? 0); index++) {
                    const range = document.createRange();
                    range.setStart(node, index);
                    range.setEnd(node, index + 1);
                    const rect = range.getBoundingClientRect();
                    if (rect.width === 0) continue;
                    if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1) outside++;
                    const key = Math.round(rect.top);
                    const row = rows.get(key);
                    rows.set(key, {
                        left: Math.min(row?.left ?? Infinity, rect.left),
                        right: Math.max(row?.right ?? -Infinity, rect.right),
                    });
                }
            }
            const descendantLayout = [...element.querySelectorAll("*")].map(child => {
                const style = getComputedStyle(child);
                return {
                    display: style.display,
                    padding: style.paddingLeft,
                    border: style.borderLeftWidth,
                    indent: style.textIndent,
                };
            });
            return {
                left: bounds.left,
                right: bounds.right,
                width: bounds.width,
                rows: [...rows.values()],
                outside,
                descendantLayout,
                fontStyle: getComputedStyle(element).fontStyle,
            };
        });
        expect(geometry.rows.length).toBeGreaterThan(3);
        expect(geometry.outside).toBe(0);
        for (const descendant of geometry.descendantLayout) {
            expect(descendant).toEqual({ padding: "0px", border: "0px", display: "inline", indent: "0px" });
        }
        for (const row of geometry.rows.slice(1, -1)) {
            expect(Math.abs(row.left - geometry.left)).toBeLessThanOrEqual(1);
            expect(row.right - row.left).toBeGreaterThan(geometry.width * 0.75);
        }
        const parentLeft = await page.locator(".item-text").filter({ hasText: /^Parent$/ }).evaluate(el =>
            el.getBoundingClientRect().left
        );
        expect(geometry.left).toBeGreaterThan(parentLeft);
        await expect(page.locator('[data-item-id="' + itemId + '"]')).toHaveAttribute("data-active", "true");
        expect(await canonicalTexts(page)).toContain(raw);

        await activateItemByText(page, "Other item");
        expect(await text.locator("blockquote").evaluate(element => ({
            padding: getComputedStyle(element).paddingLeft,
            border: getComputedStyle(element).borderLeftWidth,
            fontStyle: getComputedStyle(element).fontStyle,
        }))).toEqual(quoteBefore);
    });
