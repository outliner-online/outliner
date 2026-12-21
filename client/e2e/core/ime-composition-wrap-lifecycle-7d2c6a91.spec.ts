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

test.use({ hasTouch: true, viewport: { width: 420, height: 900 } });

test("one persistent input returns to idle after confirm/cancel and captures each new item",
    async ({ page }, testInfo) => {
        const first = "最初の項目", second = "別の項目";
        await TestHelpers.seedProjectAndNavigate(page, testInfo, [first, second]);
        const textarea = page.locator("textarea.global-textarea");
        await expect(textarea).toHaveAttribute("wrap", "off");
        const originalNode = await textarea.elementHandle();
        const bridgeStyles = () =>
            textarea.evaluate(el => [el.style.whiteSpace, el.style.wordBreak, el.style.overflowWrap]);
        const firstId = await activateItemByText(page, first);
        await expect(textarea).toHaveAttribute("data-idle-text", "");
        const idleStyles = await bridgeStyles();
        const idleWidth = (await readProxyLayout(page)).clientWidth;
        await page.keyboard.press("End");
        const session = await nativeIme(page);
        await session.compose("長い未確定入力".repeat(10));
        expectWrappedComposition(await readWrappedComposition(page, firstId));
        await session.commit("日本");
        await expect.poll(() => itemText(page, firstId)).toBe(first + "日本");
        await expect(textarea).toHaveAttribute("wrap", "off");
        expect((await readProxyLayout(page)).clientWidth).toBe(idleWidth);
        expect(await textarea.evaluate(el => el.style.width)).toBe(
            await page.locator(`.outliner-item[data-item-id="${firstId}"] .item-text`).evaluate(el =>
                el.getBoundingClientRect().width + "px"
            ),
        );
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
    await page.getByRole("button", { name: "Page actions" }).tap();
    await page.getByTestId("search-toggle-button").tap();
    await page.getByTestId("search-input").focus();
    await expect.poll(() => page.evaluate(() => (globalThis as any).editorOverlayStore.compositionOwner ?? null))
        .toBeNull();
    await expect(page.locator("textarea.global-textarea")).toHaveAttribute("wrap", "off");
    expect(await page.locator("textarea.global-textarea").evaluate(el => el.style.width)).toBe("1px");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("search-panel")).toBeHidden();
    const secondId = await activateItemByText(page, "second");
    await page.keyboard.press("End");
    await session.compose("別の入力".repeat(10));
    expectWrappedComposition(await readWrappedComposition(page, secondId));
    await session.cancel();
    await expect.poll(() => itemText(page, secondId)).toBe("second");
});

test("moving the Text caret prepares the same native surface before the first kana", async ({ page }, info) => {
    const text = "あいうえお".repeat(11);
    await TestHelpers.seedProjectAndNavigate(page, info, ["prior", text]);
    await activateItemByText(page, "prior");
    const receiver = await page.locator("textarea.global-textarea").elementHandle();
    const session = await nativeIme(page);
    await session.compose("い");
    await session.commit("い");
    const id = await activateItemByText(page, text);
    await page.keyboard.press("Home");
    const { rows } = await readWrappedComposition(page, id);
    expect(rows.length).toBeGreaterThan(2);
    let position = 0;
    for (const offset of [5, rows[1].end - 1]) {
        while (position < offset) {
            await page.keyboard.press("ArrowRight");
            position++;
        }
        await expect.poll(async () => (await readWrappedComposition(page, id)).selection, { timeout: 3000 }).toEqual([
            offset,
            offset,
        ]);
        const idle = await readWrappedComposition(page, id);
        expect(idle.focused).toBe(true);
        expect(idle.opacity).toBe(0);
        expect(idle.nativeMetrics).toEqual(idle.bodyMetrics);
        expect(idle.native).toEqual({ ...idle.body, right: undefined });
        await session.compose("あ");
        await expect.poll(() => itemText(page, id)).toBe(text.slice(0, offset) + "あ" + text.slice(offset));
        const composing = await readWrappedComposition(page, id);
        expectWrappedComposition(composing);
        expect(composing.native).toEqual(idle.native);
        expect(await receiver!.evaluate(node => node === document.activeElement)).toBe(true);
        await session.cancel();
        await expect.poll(() => itemText(page, id)).toBe(text);
    }
});

test("the native caret advances before the first edge reading redraws the item", async ({ page }, info) => {
    const text = "x".repeat(100);
    await TestHelpers.seedProjectAndNavigate(page, info, [text]);
    const id = await activateItemByText(page, text);
    const { rows } = await readWrappedComposition(page, id);
    const offset = rows[0].end - 3;
    expect(offset).toBeGreaterThan(0);
    await page.keyboard.press("Home");
    for (let i = 0; i < offset; i++) await page.keyboard.press("ArrowRight");
    const input = page.locator("textarea.global-textarea");
    const observation = await input.evaluateHandle((el: HTMLTextAreaElement, id) => ({
        frame: new Promise(resolve => {
            el.addEventListener("input", () => requestAnimationFrame(() => {
                const item = document.querySelector(`.outliner-item[data-item-id="${id}"] .item-text`);
                resolve([document.activeElement === el, el.selectionStart, el.selectionEnd, item?.textContent]);
            }), { once: true });
        }),
    }), id);
    const session = await nativeIme(page);
    await session.compose("あ");
    expect(await observation.evaluate(o => o.frame)).toEqual([true, offset + 1, offset + 1, text]);
    await expect.poll(() => itemText(page, id)).toBe(text.slice(0, offset) + "あ" + text.slice(offset));
    await session.cancel();
    await expect.poll(() => itemText(page, id)).toBe(text);
});
