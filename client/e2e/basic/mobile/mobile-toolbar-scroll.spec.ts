import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../../utils/registerCoverageHooks";
import { TestHelpers } from "../../utils/testHelpers";
import { TreeValidator } from "../../utils/treeValidation";
registerCoverageHooks();

test.use({ hasTouch: true });
for (const width of [320, 390, 430]) {
    test(`MOB-0003 at ${width}px taps change the middle item's depth, history and sibling order without scrolling`,
        async ({ page }, info) => {
            await page.setViewportSize({ width, height: 844 });
            const lines = ["Before", "Middle", "After"];
            await TestHelpers.seedProjectAndNavigate(page, info, lines);
            const bar = page.getByTestId("mobile-action-toolbar");
            const middle = page.locator(".item-text").filter({ hasText: "Middle" });
            await middle.tap();
            await expect(bar).toBeVisible();
            for (const name of ["Undo", "Redo", "Outdent", "Indent", "Add"]) {
                const button = bar.getByTitle(name, { exact: true });
                await expect(button).toBeInViewport({ ratio: 1 });
                const box = await button.boundingBox();
                expect(box!.width).toBeGreaterThanOrEqual(44);
                expect(box!.height).toBeGreaterThanOrEqual(44);
            }
            for (const name of ["Undo", "Redo"]) {
                await expect(page.getByRole("button", { name, exact: true })).toHaveCount(1);
            }
            const children = async () => (await TreeValidator.getTreeData(page)).items[0].items;
            const texts = async () => (await children()).map((item: { text: string; }) => item.text);
            const id = (await children())[1].id;
            const nested = async () => (await children())[0].items?.[0]?.id;
            const tap = async (name: string) => bar.getByTitle(name, { exact: true }).tap();
            await tap("Outdent");
            expect(await texts()).toEqual(lines);
            await tap("Indent");
            await expect.poll(nested).toBe(id);
            await tap("Undo");
            await expect.poll(texts).toEqual(lines);
            await tap("Redo");
            await expect.poll(nested).toBe(id);
            await tap("Outdent");
            await expect.poll(texts).toEqual(lines);
            await tap("Add");
            await tap("Insert Above");
            await expect.poll(texts).toEqual(["Before", "", "Middle", "After"]);
            await middle.tap();
            await tap("Add");
            await tap("Insert Below");
            await expect.poll(texts).toEqual(["Before", "", "Middle", "", "After"]);
            expect((await children())[2].id).toBe(id);
            expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
            expect(await page.evaluate(() => globalThis.scrollX)).toBe(0);
        });
}
