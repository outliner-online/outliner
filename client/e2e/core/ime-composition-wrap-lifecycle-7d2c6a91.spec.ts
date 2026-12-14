import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, itemText, nativeIme, readProxyLayout } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.use({ viewport: { width: 420, height: 900 } });

test("one persistent input returns to idle after confirm/cancel and captures each new item",
    async ({ page }, testInfo) => {
        const first = "最初の項目", second = "別の項目";
        await TestHelpers.seedProjectAndNavigate(page, testInfo, [first, second]);
        const textarea = page.locator("textarea.global-textarea");
        await expect(textarea).toHaveAttribute("wrap", "off");
        const originalNode = await textarea.elementHandle();
        const bridgeStyles = () =>
            textarea.evaluate(el => [el.style.whiteSpace, el.style.wordBreak, el.style.overflowWrap]);
        const idleStyles = await bridgeStyles();
        const idleWidth = (await readProxyLayout(page)).clientWidth;
        const firstId = await activateItemByText(page, first);
        await page.keyboard.press("End");
        const session = await nativeIme(page);
        await session.compose("長い未確定入力".repeat(10));
        expectWrappedComposition(await readWrappedComposition(page, firstId));
        await session.commit("日本");
        await expect.poll(() => itemText(page, firstId)).toBe(first + "日本");
        await expect(textarea).toHaveAttribute("wrap", "off");
        expect((await readProxyLayout(page)).clientWidth).toBe(idleWidth);
        expect(await textarea.evaluate(el => el.style.width)).toBe("1px");
        expect(await bridgeStyles()).toEqual(idleStyles);
        const secondId = await activateItemByText(page, second);
        await page.keyboard.press("End");
        await session.compose("次の未確定入力".repeat(10));
        expectWrappedComposition(await readWrappedComposition(page, secondId));
        expect(await originalNode!.evaluate(node => node === document.querySelector("textarea.global-textarea"))).toBe(
            true,
        );
        await session.cancel();
        await expect.poll(() => itemText(page, secondId)).toBe(second);
        await expect.poll(() => page.evaluate(() => (globalThis as any).editorOverlayStore.compositionOwner ?? null))
            .toBeNull();
        await expect(textarea).toHaveAttribute("wrap", "off");
        expect(await page.locator(".composition-measure").textContent()).toBe("");
        expect(await bridgeStyles()).toEqual(idleStyles);
        await page.reload();
        await TestHelpers.waitForOutlinerItems(page);
        await activateItemByText(page, second);
        await page.keyboard.press("End");
        const reloadedSession = await nativeIme(page);
        await reloadedSession.compose("再入力");
        expectWrappedComposition(await readWrappedComposition(page, secondId));
        await reloadedSession.commit("再入力");
        await expect.poll(() => itemText(page, secondId)).toBe(second + "再入力");
    });

test("blur retires the presentation and a later composition uses current geometry", async ({ page }, testInfo) => {
    await TestHelpers.seedProjectAndNavigate(page, testInfo, ["first", "second"]);
    const firstId = await activateItemByText(page, "first");
    await page.keyboard.press("End");
    const session = await nativeIme(page);
    await session.compose("にほん");
    expectWrappedComposition(await readWrappedComposition(page, firstId));
    await page.getByTestId("search-toggle-button").click();
    await page.getByTestId("search-input").focus();
    await expect.poll(() => page.evaluate(() => (globalThis as any).editorOverlayStore.compositionOwner ?? null))
        .toBeNull();
    await expect(page.locator("textarea.global-textarea")).toHaveAttribute("wrap", "off");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("search-panel")).toBeHidden();
    const secondId = await activateItemByText(page, "second");
    await page.keyboard.press("End");
    await session.compose("別の入力".repeat(10));
    expectWrappedComposition(await readWrappedComposition(page, secondId));
    await session.cancel();
    await expect.poll(() => itemText(page, secondId)).toBe("second");
});
