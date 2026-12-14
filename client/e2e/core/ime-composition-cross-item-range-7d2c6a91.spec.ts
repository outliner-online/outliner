import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, localCursors, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.use({ viewport: { width: 420, height: 900 } });

for (const reversed of [false, true]) {
    for (const confirm of [true, false]) {
        test(
            `${reversed ? "backward" : "forward"} cross-item replacement ${
                confirm ? "confirms" : "cancels"
            } at the surviving item`,
            async ({ page }, testInfo) => {
                const { pageName } = await TestHelpers.seedProjectAndNavigate(page, testInfo, [
                    "prefixOLD",
                    "MIDDLE",
                    "OLDsuffix",
                    "After item",
                ]);
                const firstId = await page.locator(".outliner-item").filter({
                    has: page.locator(".item-text", { hasText: /^prefixOLD$/ }),
                }).getAttribute("data-item-id");
                expect(firstId).not.toBeNull();
                const startText = reversed ? "OLDsuffix" : "prefixOLD";
                const startId = await activateItemByText(page, startText);
                await page.keyboard.press("Home");
                for (let index = 0; index < (reversed ? 3 : 6); index++) await page.keyboard.press("ArrowRight");
                await expect.poll(() => localCursors(page)).toEqual([{ itemId: startId, offset: reversed ? 3 : 6 }]);
                // Fourteen logical characters include both item boundaries and the complete middle item.
                for (let index = 0; index < 14; index++) {
                    await page.keyboard.press(reversed ? "Shift+ArrowLeft" : "Shift+ArrowRight");
                }
                await expect.poll(() => page.evaluate(() => (globalThis as any).editorOverlayStore.getSelectedText()))
                    .toBe("OLD\nMIDDLE\nOLD");
                const input = page.locator("textarea.global-textarea");
                await expect(input).toHaveValue("prefixOLD\nMIDDLE\nOLDsuffix");
                await expect.poll(() => input.evaluate(el => {
                    const native = el as HTMLTextAreaElement;
                    return [native.selectionStart, native.selectionEnd, native.selectionDirection];
                })).toEqual([6, 20, reversed ? "backward" : "forward"]);
                const session = await nativeIme(page), reading = "長い日本語の未確定入力".repeat(6);
                await session.compose(reading);
                await expect.poll(() =>
                    page.evaluate(() => (globalThis as any).editorOverlayStore.compositionOwner?.itemId)
                )
                    .toBe(firstId);
                await expect.poll(() => itemText(page, firstId!)).toBe("prefix" + reading + "suffix");
                const layout = await readWrappedComposition(page, firstId!);
                expectWrappedComposition(layout);
                expect(layout.value).toBe("prefix" + reading + "suffix");
                expect(layout.rows.length).toBeGreaterThan(2);
                if (confirm) await session.commit("日本");
                else await session.cancel();
                const finalText = confirm ? "prefix日本suffix" : "prefixsuffix";
                await expect.poll(() => canonicalTexts(page)).toEqual([pageName, finalText, "After item"]);
                await expect.poll(() => localCursors(page)).toEqual([{ itemId: firstId!, offset: confirm ? 8 : 6 }]);
                await expect(input).toHaveAttribute("wrap", "off");
            },
        );
    }
}
