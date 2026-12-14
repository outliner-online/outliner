import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-0003
 *  Title   : Native IME composition presentation follows the active cursor
 *  Source  : docs/client-features.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, localCursors, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.describe("IME-0003: Native composition presentation lifecycle", () => {
    test("native preedit paint replaces the primary custom caret only during composition",
        async ({ page }, testInfo) => {
            await TestHelpers.seedProjectAndNavigate(page, testInfo, ["前後"]);
            const id = await activateItemByText(page, "前後");
            await page.keyboard.press("Home");
            await page.keyboard.press("ArrowRight");
            const input = page.locator("textarea.global-textarea");
            const originalNode = await input.elementHandle();
            const session = await nativeIme(page);

            // CDP exercises native preedit paint on the production input. Actual OS
            // candidate positioning and platform underline rendering need native evidence.
            await session.compose("にほんご");
            await expect.poll(() => itemText(page, id)).toBe("前にほんご後");
            await expect(input).toHaveClass(/ime-input/);
            await expect(input).toHaveValue("前にほんご後");
            expectWrappedComposition(await readWrappedComposition(page, id));
            const masked = page.locator(`.outliner-item[data-item-id="${id}"] .native-preedit-glyph`);
            await expect(masked).toHaveText("にほんご");
            await expect(page.locator(".cursor.native-composition")).toHaveCSS("visibility", "hidden");
            await testInfo.attach("native-preedit-presentation", {
                body: await page.screenshot(),
                contentType: "image/png",
            });

            await session.commit("日本語");
            await expect.poll(() => itemText(page, id)).toBe("前日本語後");
            await expect(input).not.toHaveClass(/ime-input/);
            await expect(input).toHaveCSS("opacity", "0");
            await expect(masked).toHaveCount(0);
            await expect(page.locator(".cursor.native-composition")).toHaveCount(0);
            await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 4 }]);
            expect(await originalNode!.evaluate(node => node === document.querySelector("textarea.global-textarea")))
                .toBe(true);
            await expect(input).toBeFocused();
        });
});
