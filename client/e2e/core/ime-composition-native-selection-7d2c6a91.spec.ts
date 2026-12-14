import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, nativeSelectionGeometry, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.use({ viewport: { width: 420, height: 360 } });

test("earlier native clauses stay selected, visible, and untouched through resize", async ({ page }, testInfo) => {
    await TestHelpers.seedProjectAndNavigate(page, testInfo, ["prefix"]);
    const id = await activateItemByText(page, "prefix");
    await page.keyboard.press("End");
    const input = page.locator("textarea.global-textarea");
    const originalNode = await input.elementHandle();
    const session = await nativeIme(page);
    const reading = "ながいにほんごのへんかんちゅう".repeat(20);
    await session.compose(reading);
    await expect.poll(() => itemText(page, id)).toBe("prefix" + reading);
    await expect.poll(async () => {
        const caret = await nativeSelectionGeometry(page);
        return caret.top >= caret.visibleTop && caret.bottom <= caret.visibleBottom;
    }).toBe(true);
    // Audit application writes while leaving browser-native editing unmodified.
    await input.evaluate(node => {
        const input = node as HTMLTextAreaElement;
        const writes: string[] = [];
        (globalThis as any).__nativeCompositionWrites = writes;
        for (const key of ["value", "selectionStart", "selectionEnd", "selectionDirection"]) {
            const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, key)!;
            Object.defineProperty(input, key, {
                configurable: true,
                get() {
                    return descriptor.get!.call(input);
                },
                set(value) {
                    writes.push(key);
                    descriptor.set!.call(input, value);
                },
            });
        }
        const select = input.setSelectionRange.bind(input);
        input.setSelectionRange = (...args) => {
            writes.push("setSelectionRange");
            select(...args);
        };
    });
    // A native clause near the start is selected even though composition continues many rows below.
    await session.compose(reading, 4, 8);
    await expect(input).toHaveValue("prefix" + reading);
    await expect.poll(async () => (await readWrappedComposition(page, id)).selection).toEqual([10, 14]);
    await expect.poll(async () => {
        const caret = await nativeSelectionGeometry(page);
        return caret.top >= caret.visibleTop && caret.bottom <= caret.visibleBottom;
    }).toBe(true);
    for (const width of [340, 520, 420]) {
        await page.setViewportSize({ width, height: 360 });
        await expect.poll(async () => {
            const state = await readWrappedComposition(page, id);
            return Math.abs(state.native.width - state.body.width);
        }).toBeLessThanOrEqual(1);
        const state = await readWrappedComposition(page, id);
        expectWrappedComposition(state);
        expect(state.selection).toEqual([10, 14]);
        const caret = await nativeSelectionGeometry(page);
        expect(caret.top).toBeGreaterThanOrEqual(caret.visibleTop);
        expect(caret.bottom).toBeLessThanOrEqual(caret.visibleBottom);
    }
    expect(await originalNode!.evaluate(node => node === document.querySelector("textarea.global-textarea"))).toBe(
        true,
    );
    expect(await page.evaluate(() => (globalThis as any).__nativeCompositionWrites)).toEqual([]);
    await testInfo.attach("earlier-native-clause-after-resize", {
        body: await page.screenshot(),
        contentType: "image/png",
    });
    await session.cancel();
    await expect.poll(() => itemText(page, id)).toBe("prefix");
});

test("native caret at an exact soft-wrap boundary uses the following visual row", async ({ page }, testInfo) => {
    await TestHelpers.seedProjectAndNavigate(page, testInfo, ["prefix"]);
    const id = await activateItemByText(page, "prefix");
    await page.keyboard.press("End");
    const session = await nativeIme(page), reading = "あ".repeat(180);
    await session.compose(reading);
    await expect.poll(() => itemText(page, id)).toBe("prefix" + reading);
    const layout = await readWrappedComposition(page, id);
    const boundary = layout.rows[2].start;
    await session.compose(reading, boundary - "prefix".length);
    await expect.poll(async () => (await readWrappedComposition(page, id)).selection).toEqual([boundary, boundary]);
    await expect.poll(async () => {
        const caret = await nativeSelectionGeometry(page);
        return caret.top >= caret.visibleTop && caret.bottom <= caret.visibleBottom;
    }).toBe(true);
    const observed = await page.evaluate(() => (globalThis as any).editorOverlayStore.refreshCompositionLayout());
    const glyph = await nativeSelectionGeometry(page);
    const rowHeight = (await readWrappedComposition(page, id)).rowHeight;
    expect(observed.offset).toBe(boundary);
    expect(Math.abs(observed.left - glyph.left)).toBeLessThanOrEqual(1);
    // Both sources describe the same row; native geometry includes CSS half-leading.
    const glyphHeight = await page.locator(`.outliner-item[data-item-id="${id}"] .native-preedit-glyph`)
        .evaluate(el => {
            const range = document.createRange();
            range.setStart(el.firstChild!, 0);
            range.setEnd(el.firstChild!, 1);
            return range.getBoundingClientRect().height;
        });
    expect(Math.abs(observed.top - (glyph.top - (rowHeight - glyphHeight) / 2))).toBeLessThanOrEqual(1);
    await session.cancel();
    await expect.poll(() => itemText(page, id)).toBe("prefix");
});
