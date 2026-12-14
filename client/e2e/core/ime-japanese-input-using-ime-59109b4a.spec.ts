import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-0001
 *  Title   : Japanese Input using IME
 *  Source  : docs/client-features.yaml
 */
import { expect, type Page, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { localCursors } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

async function activateInsertionPoint(page: Page) {
    const id = await activateItemByText(page, "前後");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 1 }]);
    return id;
}

test.describe("IME-0001: Japanese Input using IME", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["前後"]);
    });

    // CDP drives the browser's native composition pipeline; OS candidate windows
    // and platform-specific underline appearance are verified by the native suite.
    test("Intermediate text is displayed at cursor position", async ({ page }) => {
        const id = await activateInsertionPoint(page);
        const session = await nativeIme(page);
        await session.compose("にほん");
        await expect(page.locator("textarea.global-textarea")).toHaveValue("前にほん後");
        await expect.poll(() => itemText(page, id)).toBe("前にほん後");
        await expect.poll(() => canonicalTexts(page)).toContain("前にほん後");
        await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 4 }]);
        await session.cancel();
        await expect.poll(() => itemText(page, id)).toBe("前後");
    });

    test("Candidate conversion text is displayed at cursor position", async ({ page }) => {
        const id = await activateInsertionPoint(page);
        const session = await nativeIme(page);
        await session.compose("にほん");
        await expect.poll(() => itemText(page, id)).toBe("前にほん後");
        await session.compose("日本");
        await expect(page.locator("textarea.global-textarea")).toHaveValue("前日本後");
        await expect.poll(() => itemText(page, id)).toBe("前日本後");
        await expect.poll(() => canonicalTexts(page)).toContain("前日本後");
        await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 3 }]);
        await session.cancel();
        await expect.poll(() => itemText(page, id)).toBe("前後");
    });

    test("Japanese IME input is possible", async ({ page }) => {
        const id = await activateInsertionPoint(page);
        const session = await nativeIme(page);
        await session.compose("にほんご");
        await expect.poll(() => itemText(page, id)).toBe("前にほんご後");
        await session.commit("日本語");
        await expect(page.locator("textarea.global-textarea")).toHaveValue("前日本語後");
        await expect.poll(() => itemText(page, id)).toBe("前日本語後");
        await expect.poll(() => canonicalTexts(page)).toContain("前日本語後");
        await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 4 }]);

        // The next independent input inserts exactly once at the committed caret.
        await page.keyboard.insertText("。");
        await expect.poll(() => itemText(page, id)).toBe("前日本語。後");
        await expect.poll(() => canonicalTexts(page)).toContain("前日本語。後");
        await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset: 5 }]);
    });
});
