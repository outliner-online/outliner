import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../../utils/registerCoverageHooks";
import { TestHelpers } from "../../utils/testHelpers";
import { TreeValidator } from "../../utils/treeValidation";
registerCoverageHooks();

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
test("MOB-0003 Cancel preserves the insertion point and page search ends editing", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["First", "Middle", "Last"]);
    const bar = page.getByTestId("mobile-action-toolbar");
    const middle = page.locator(".item-text").filter({ hasText: "Middle" });
    await expect(middle).toBeVisible();
    await expect(bar).toBeHidden();
    await middle.tap();
    await expect(bar).toBeVisible();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    const add = bar.getByTitle("Add", { exact: true });
    await add.tap();
    await bar.getByText("Cancel").tap();
    await expect(page.locator(".global-textarea")).toBeFocused();
    await page.keyboard.type("x");
    await expect.poll(async () => (await TreeValidator.getTreeData(page)).items[0].items[1].text).toBe("Mxiddle");
    await add.tap();
    await expect(bar.getByText("Above")).toBeVisible();
    const search = page.getByTestId("search-pages-input");
    await search.tap();
    await expect(search).toBeFocused();
    await expect(bar).toBeHidden();
    await page.keyboard.type("abc");
    await expect(search).toHaveValue("abc");
});

test("MOB-0003 last caret clears the bar across viewport contraction and expansion", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, Array.from({ length: 30 }, (_, i) => "Line " + i));
    await page.locator(".item-text").filter({ hasText: "Line 29" }).tap();
    await page.keyboard.press("End");
    for (const height of [844, 440, 844]) {
        await page.setViewportSize({ width: 390, height });
        await expect.poll(async () => page.evaluate(() => {
            const bar = document.querySelector(".mobile-action-toolbar")?.getBoundingClientRect();
            const caret = document.querySelector(".cursor.active")?.getBoundingClientRect();
            const vv = globalThis.visualViewport!;
            return !!bar && !!caret && caret.top >= vv.offsetTop && caret.bottom < bar.top
                && Math.abs(bar.bottom - vv.height - vv.offsetTop) < 2;
        })).toBe(true);
    }
});
