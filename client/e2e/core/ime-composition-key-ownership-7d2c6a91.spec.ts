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

test("IME-owned keys bypass outline shortcuts and the next independent key works normally",
    async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["Parent", "prefix", "After item"]);
        const id = await activateItemByText(page, "prefix");
        await page.keyboard.press("End");
        const session = await nativeIme(page);
        await session.compose("にほん");
        await expect.poll(() => itemText(page, id)).toBe("prefixにほん");
        const texts = await canonicalTexts(page), cursors = await localCursors(page);
        const parentId = await page.locator(`.outliner-item[data-item-id="${id}"]`).evaluate(el =>
            el.parentElement?.closest(".outliner-item")?.getAttribute("data-item-id") ?? null
        );
        // CDP has no OS candidate window. These events only verify the application's ownership guard.
        for (const key of [" ", "Enter", "Escape", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
            const prevented = await page.locator("textarea.global-textarea").evaluate((el, key) => {
                const event = new KeyboardEvent("keydown", { key, isComposing: true, bubbles: true, cancelable: true });
                el.dispatchEvent(event);
                return event.defaultPrevented;
            }, key);
            expect(prevented).toBe(false);
            expect(await canonicalTexts(page)).toEqual(texts);
            expect(await localCursors(page)).toEqual(cursors);
            expect(
                await page.locator(`.outliner-item[data-item-id="${id}"]`).evaluate(el =>
                    el.parentElement?.closest(".outliner-item")?.getAttribute("data-item-id") ?? null
                ),
            ).toBe(parentId);
            await expect(page.locator("#slash-command-listbox")).toBeHidden();
            await expect(page.locator(".slash-command-palette")).toHaveAttribute("data-is-visible", "false");
        }
        await session.commit("日本");
        await expect.poll(() => itemText(page, id)).toBe("prefix日本");
        const count = (await canonicalTexts(page)).length;
        await page.keyboard.press("Enter");
        await expect.poll(async () => (await canonicalTexts(page)).length).toBe(count + 1);
        await page.keyboard.type("next");
        await expect.poll(async () => (await canonicalTexts(page)).includes("next")).toBe(true);
    });
