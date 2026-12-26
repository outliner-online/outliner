import { expect, test } from "@playwright/test";
import { CursorValidator } from "../utils/cursorValidation";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();

for (const selection of [false, true]) {
    test("title menus preserve " + (selection ? "a selected range" : "the caret") + " through replacement and Enter",
        async ({ page }, info) => {
            await TestHelpers.seedProjectAndNavigate(page, info, ["Alpha", "Beta"]);
            const item = page.locator(".item-text").filter({ hasText: "Alpha" });
            await item.click();
            await page.keyboard.press("Home");
            await page.keyboard.press("ArrowRight");
            if (selection) await page.keyboard.press("Shift+ArrowRight");
            const saved = await CursorValidator.getCursorData(page);
            expect(saved.cursorInstances[0].offset).toBe(selection ? 2 : 1);
            if (selection) expect(saved.selections[0]).toMatchObject({ startOffset: 1, endOffset: 2 });
            for (const name of ["+ Insert", "Page actions"]) {
                const button = page.locator(".outliner-toolbar").getByRole("button", { name, exact: true });
                const background = () => button.evaluate(el => getComputedStyle(el).backgroundColor);
                const idle = await background();
                await button.hover();
                expect(await background()).not.toBe(idle);
                await button.click();
                await expect(button).toHaveAttribute("aria-expanded", "true");
                expect(await background()).not.toBe(idle);
                await button.click();
                await expect(button).toHaveAttribute("aria-expanded", "false");
                await button.press("Enter");
                await expect(button).toHaveAttribute("aria-expanded", "true");
                await page.setViewportSize({ width: 720, height: 800 });
                await expect(button).toHaveCount(0);
                await page.setViewportSize({ width: 1280, height: 800 });
                await expect(button).toHaveAttribute("aria-expanded", "true");
                await button.focus();
                await page.keyboard.press("Tab");
                await expect(
                    name === "+ Insert" ? page.getByTestId("add-item-button") : page.getByTestId("graph-view-button"),
                ).toBeFocused();
                await page.keyboard.press("Escape");
                await expect(button).toBeFocused();
                await expect(button).toHaveCSS("outline-style", "solid");
                await expect(button).toHaveAttribute("aria-expanded", "false");
                await button.click();
                await page.locator(".outliner").first().click({ position: { x: 25, y: 400 } });
                await expect(button).toHaveAttribute("aria-expanded", "false");
                const after = await CursorValidator.getCursorData(page);
                expect(after.cursorInstances).toEqual(saved.cursorInstances);
                expect(after.selections).toEqual(saved.selections);
            }
            await page.locator(".global-textarea").focus();
            await page.keyboard.type("X");
            const rows = page.locator("#outliner-tree .item-text");
            await expect(rows.first()).toHaveText(selection ? "AXpha" : "AXlpha");
            await page.keyboard.press("Enter");
            await expect(rows).toHaveText(["AX", selection ? "pha" : "lpha", "Beta"]);
            await page.keyboard.press("Shift+ArrowRight");
            expect((await CursorValidator.getCursorData(page)).selections).toHaveLength(1);
            await page.locator(".outliner").first().click({ position: { x: 25, y: 400 } });
            expect((await CursorValidator.getCursorData(page)).selections).toHaveLength(0);
        });
}
