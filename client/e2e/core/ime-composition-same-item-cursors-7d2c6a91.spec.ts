import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { localCursors, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

for (const confirm of [true, false]) {
    test(`two carets in one item ${confirm ? "confirm" : "cancel"} without duplicating the native buffer`,
        async ({ page }, testInfo) => {
            const original = "prefixsuffix";
            await TestHelpers.seedProjectAndNavigate(page, testInfo, [original]);
            const id = await activateItemByText(page, original);
            await page.keyboard.press("Home");
            for (let index = 0; index < 6; index++) await page.keyboard.press("ArrowRight");
            await page.evaluate(id => {
                (globalThis as any).editorOverlayStore.addCursor({
                    itemId: id,
                    offset: 0,
                    isActive: true,
                    userId: "local",
                });
            }, id);
            await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 0 }, { itemId: id, offset: 6 }]);
            await page.locator("textarea.global-textarea").focus();
            const nativeOffset = await page.locator("textarea.global-textarea").evaluate(el =>
                (el as HTMLTextAreaElement).selectionStart
            );
            expect([0, 6]).toContain(nativeOffset);
            const session = await nativeIme(page);
            for (const reading of ["に", "にほんご", "にほん"]) {
                await session.compose(reading);
                await expect.poll(async () => (await canonicalTexts(page)).filter(value => value.includes("prefix")))
                    .toEqual([reading + "prefix" + reading + "suffix"]);
                const expectedNative = original.slice(0, nativeOffset) + reading + original.slice(nativeOffset);
                await expect.poll(async () => (await readWrappedComposition(page, id)).value).toBe(expectedNative);
            }
            if (confirm) await session.commit("日本");
            else await session.cancel();
            const expected = confirm ? "日本prefix日本suffix" : original;
            await expect.poll(() => itemText(page, id)).toBe(expected);
            expect((await canonicalTexts(page)).filter(value => value.includes("prefix"))).toEqual([expected]);
            await expect.poll(() => localCursors(page)).toEqual([
                { itemId: id, offset: confirm ? 2 : 0 },
                { itemId: id, offset: confirm ? 10 : 6 },
            ]);
        });
}
