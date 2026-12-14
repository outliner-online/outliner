import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature FMT-9a6d2b31
 * Active raw syntax uses uniform metrics while inactive formatting is retained.
 */
import { expect, type Locator, test } from "@playwright/test";
import { CursorValidator } from "../utils/cursorValidation";
import { activateItemByText, canonicalTexts, nativeIme } from "../utils/imeProxyHelpers";
import { TestHelpers } from "../utils/testHelpers";

const RAW = "[[Bold]] [/ ital] [-cut] " + String.fromCharCode(96) + "code" + String.fromCharCode(96) + " [Page]";

const metrics = (text: Locator) =>
    text.evaluate(element => {
        const keys = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing"] as const;
        const base = getComputedStyle(element);
        const expected = keys.map(key => base[key]);
        const descendants = [...element.querySelectorAll("*")].map(child => {
            const style = getComputedStyle(child);
            return {
                tag: child.tagName,
                metrics: keys.map(key => style[key]),
                display: style.display,
                spacing: [
                    style.marginTop,
                    style.marginRight,
                    style.marginBottom,
                    style.marginLeft,
                    style.paddingTop,
                    style.paddingRight,
                    style.paddingBottom,
                    style.paddingLeft,
                    style.borderTopWidth,
                    style.borderRightWidth,
                    style.borderBottomWidth,
                    style.borderLeftWidth,
                ],
            };
        });
        return { expected, descendants };
    });

async function expectUniform(text: Locator) {
    const result = await metrics(text);
    expect(result.descendants.length).toBeGreaterThan(0);
    for (const descendant of result.descendants) {
        expect(descendant.metrics, descendant.tag).toEqual(result.expected);
        expect(descendant.display, descendant.tag).toBe("inline");
        expect(descendant.spacing, descendant.tag).toEqual(Array(12).fill("0px"));
    }
    return result.expected;
}

test("active syntax keeps offsets and color highlighting, then restores inactive formatting",
    async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo, [RAW, "Other item"]);
        const text = page.locator(".item-text").filter({ hasText: "Bold" }).last();
        const inactive = await text.evaluate(element => ({
            text: element.textContent,
            bold: getComputedStyle(element.querySelector("strong")!).fontWeight,
            italic: getComputedStyle(element.querySelector("em")!).fontStyle,
            code: getComputedStyle(element.querySelector("code")!).fontFamily,
        }));
        const itemId = await activateItemByText(page, "Bold");
        await expect(text).toHaveText(RAW);
        await expectUniform(text);
        expect(await canonicalTexts(page)).toContain(RAW);
        const controlColor = await text.locator(".control-char").first().evaluate(el => getComputedStyle(el).color);
        const textColor = await text.evaluate(el => getComputedStyle(el).color);
        expect(controlColor).not.toBe(textColor);

        await page.getByTestId("search-toggle-button").click();
        await page.getByTestId("search-input").fill("Bold");
        await expect(text.locator(".search-highlight")).toHaveText("Bold");
        await activateItemByText(page, "Bold");
        await expectUniform(text);
        await expect(text.locator(".search-highlight")).toHaveCSS("background-color", "rgb(255, 243, 205)");

        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
        const state = await CursorValidator.getCursorData(page);
        const local = state.cursorInstances.filter((cursor: any) => (cursor.userId ?? "local") === "local");
        expect(local).toHaveLength(1);
        expect(local[0]).toMatchObject({ itemId, offset: RAW.length });
        await expect.poll(() => page.evaluate(() => (globalThis as any).editorOverlayStore.getSelectedText())).toBe(
            RAW,
        );
        expect(await canonicalTexts(page)).toContain(RAW);

        await activateItemByText(page, "Other item");
        await expect(text).toHaveText(inactive.text!);
        const restored = await text.evaluate(element => ({
            bold: getComputedStyle(element.querySelector("strong")!).fontWeight,
            italic: getComputedStyle(element.querySelector("em")!).fontStyle,
            code: getComputedStyle(element.querySelector("code")!).fontFamily,
        }));
        expect(restored).toEqual({ bold: inactive.bold, italic: inactive.italic, code: inactive.code });
    });

test("active typography stays constant across composition and cancellation", async ({ page }, testInfo) => {
    await TestHelpers.seedProjectAndNavigate(page, testInfo, [RAW]);
    const itemId = await activateItemByText(page, "Bold");
    await page.keyboard.press("End");
    const text = page.locator('[data-item-id="' + itemId + '"] .item-text');
    const before = await expectUniform(text);
    const cursors = (await CursorValidator.getCursorData(page)).cursorInstances;
    const beforeHeight = await text.evaluate(el => el.getBoundingClientRect().height);
    const session = await nativeIme(page);
    await session.compose("にほん");
    await expect(text).toHaveText(RAW + "にほん");
    expect(await expectUniform(text)).toEqual(before);
    await session.cancel();
    await expect(text).toHaveText(RAW);
    expect(await expectUniform(text)).toEqual(before);
    expect(await text.evaluate(el => el.getBoundingClientRect().height)).toBe(beforeHeight);
    expect((await CursorValidator.getCursorData(page)).cursorInstances).toEqual(cursors);
    expect(await canonicalTexts(page)).toContain(RAW);
});
