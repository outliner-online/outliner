import { openInsert } from "../utils/pageCommands";
import "../utils/registerAfterEachSnapshot";
import { expect, type Page, test } from "@playwright/test";
import { CursorValidator } from "../utils/cursorValidation";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";

// Full headless Chromium has tab activation semantics. The standalone headless
// shell can keep both documents focused even after bringToFront().
test.use({ channel: "chromium" });
registerCoverageHooks();

async function positions(page: Page) {
    return (await CursorValidator.getCursorData(page)).cursorInstances;
}

test.beforeEach(async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["Alpha", "Beta"]);
    await page.locator(".item-text").filter({ hasText: "Alpha" }).click();
    await page.keyboard.press("Home");
    await expect(page.locator(".global-textarea")).toBeFocused();
    await expect(page.locator(".editor-overlay .cursor")).toHaveCount(1);
});

test("search owns typing through cursor updates and blink restarts", async ({ page }) => {
    const search = page.getByTestId("search-pages-input");
    const carets = page.locator(".editor-overlay .cursor");
    const text = await page.locator(".item-text").allTextContents();
    const before = await positions(page);
    await search.click();
    await expect(search).toBeFocused({ timeout: 5000 });
    await expect(carets).toHaveCount(0);
    expect(await positions(page)).toEqual(before);
    await page.keyboard.type("query");
    await expect(search).toHaveValue("query");
    await page.evaluate(() => {
        const store = globalThis.editorOverlayStore;
        const cursor = store.getLocalCursorInstances()[0];
        store.updateCursor({ ...store.cursors[cursor.cursorId], offset: 2 });
        store.startCursorBlink();
    });
    await expect(carets).toHaveCount(0);
    expect(await page.evaluate(async () => {
        const until = performance.now() + 1200;
        while (performance.now() < until) {
            await new Promise(requestAnimationFrame);
            if (document.querySelector(".editor-overlay .cursor")) return false;
        }
        return true;
    })).toBe(true);
    await expect(search).toBeFocused({ timeout: 5000 });
    expect(await page.locator(".item-text").allTextContents()).toEqual(text);
    await page.locator(".global-textarea").focus();
    await expect(carets).toHaveAttribute("data-offset", "2");
});

test("keyboard and programmatic focus preserve both editing positions", async ({ page }) => {
    const proxy = page.locator(".global-textarea");
    const search = page.getByTestId("search-pages-input");
    const carets = page.locator(".editor-overlay .cursor");
    await page.keyboard.press("Control+Shift+Alt+ArrowDown");
    await expect(carets).toHaveCount(2);
    const before = await positions(page);
    expect(before).toHaveLength(2);
    // Tab is an outline edit. Use Chromium's native access-key navigation.
    await search.evaluate(input => input.setAttribute("accesskey", "q"));
    const session = await page.context().newCDPSession(page);
    // Chromium needs the unmodified text for access keys even with Alt held.
    const accessKey = () => session.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        modifiers: 1,
        key: "q",
        code: "KeyQ",
        windowsVirtualKeyCode: 81,
        isSystemKey: true,
        text: "q",
        unmodifiedText: "q",
    });
    for (const transfer of [accessKey, () => search.focus()]) {
        await transfer();
        await expect(search).toBeFocused({ timeout: 5000 });
        await expect(carets).toHaveCount(0);
        expect(await positions(page)).toEqual(before);
        await proxy.focus();
        // Let the native selectionchange and its animation-frame readback settle.
        await page.evaluate(() =>
            new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        );
        await expect(carets).toHaveCount(2);
        expect(await positions(page)).toEqual(before);
    }
    await page.keyboard.type("X");
    await expect(page.locator(".item-text").filter({ hasText: "Alpha" })).toHaveText("XAlpha");
    await expect(page.locator(".item-text").filter({ hasText: "Beta" })).toHaveText("XBeta");
});

test("a background document loses carets even with the proxy still active", async ({ page, context }) => {
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    const focused = () => page.evaluate(() => document.hasFocus());
    expect(await focused()).toBe(true);
    const before = await positions(page);
    const other = await context.newPage();
    await other.bringToFront();
    await expect.poll(focused, { timeout: 5000 }).toBe(false);
    expect(await page.evaluate(() => document.activeElement?.matches(".global-textarea"))).toBe(true);
    await expect(page.locator(".editor-overlay .cursor")).toHaveCount(0);
    expect(await positions(page)).toEqual(before);
    await page.bringToFront();
    await expect.poll(focused, { timeout: 5000 }).toBe(true);
    await expect(page.locator(".editor-overlay .cursor")).toHaveCount(1);
    expect(await positions(page)).toEqual(before);
    await other.close();
});

test("Add Item keeps focus and a solid reduced-motion caret", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const items = page.locator(".outliner-item");
    const count = await items.count();
    await openInsert(page);
    await page.getByTestId("add-item-button").click();
    await expect(items).toHaveCount(count + 1);
    await expect(page.locator(".global-textarea")).toBeFocused();
    const caret = page.locator(".editor-overlay .cursor.active");
    await expect(caret).toBeVisible();
    await expect(caret).toHaveCSS("animation-name", "none");
    await expect(caret).toHaveCSS("opacity", "1");
});
