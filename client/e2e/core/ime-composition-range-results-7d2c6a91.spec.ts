import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { localCursors } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

for (const confirm of [true, false]) {
    test(`range replacement ${confirm ? "confirms" : "cancels"} with exact canonical text`,
        async ({ page }, testInfo) => {
            const original = "prefixOLDsuffix";
            await TestHelpers.seedProjectAndNavigate(page, testInfo, [original]);
            const id = await activateItemByText(page, original);
            await page.keyboard.press("Home");
            for (let index = 0; index < 6; index++) await page.keyboard.press("ArrowRight");
            for (let index = 0; index < 3; index++) await page.keyboard.press("Shift+ArrowRight");
            const input = page.locator("textarea.global-textarea");
            await expect.poll(() =>
                input.evaluate(
                    el => [(el as HTMLTextAreaElement).selectionStart, (el as HTMLTextAreaElement).selectionEnd],
                )
            ).toEqual([6, 9]);
            const session = await nativeIme(page);
            await session.compose("にほん");
            await expect.poll(() => itemText(page, id)).toBe("prefixにほんsuffix");
            if (confirm) await session.commit("日本");
            else await session.cancel();
            // Native cancellation discards the preedit after replacing the selected OLD text.
            const expected = confirm ? "prefix日本suffix" : "prefixsuffix";
            await expect.poll(() => itemText(page, id)).toBe(expected);
            expect((await canonicalTexts(page)).filter(value => value.includes("prefix"))).toEqual([expected]);
            await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: confirm ? 8 : 6 }]);
            if (!confirm) {
                await expect.poll(() =>
                    input.evaluate(
                        el => [(el as HTMLTextAreaElement).selectionStart, (el as HTMLTextAreaElement).selectionEnd],
                    )
                ).toEqual([6, 6]);
            }
        });
}
