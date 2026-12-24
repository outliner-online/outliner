import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature FTR-5311a0cd
 *  Title   : Native Mermaid source editing
 *  Source  : docs/client-features/dia-native-mermaid-source-editing-5311a0cd.yaml
 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { insertDiagram, readSource, seedSource } from "../utils/diagramTestHelpers";
import { TestHelpers } from "../utils/testHelpers";

async function typeAtEnd(page: Page, row: Locator, text: string) {
    await row.locator(".item-content").click();
    await page.keyboard.press("End");
    await page.keyboard.type(text);
}

test.describe("FTR-5311a0cd: Diagram source edits join the chronological history", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        test.setTimeout(120000);
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["first", "", "last"]);
        await expect(page.locator(".outliner-item")).toHaveCount(4, { timeout: 10000 });
    });

    test("Text → Diagram → Text undo in reverse order and redo forward", async ({ page }) => {
        const firstId = await page.locator(".outliner-item", { hasText: "first" }).getAttribute("data-item-id");
        const lastId = await page.locator(".outliner-item", { hasText: "last" }).getAttribute("data-item-id");
        const first = page.locator(`.outliner-item[data-item-id="${firstId}"]`);
        const last = page.locator(`.outliner-item[data-item-id="${lastId}"]`);
        const { diagramId, occurrenceId } = await insertDiagram(page, page.locator(".outliner-item").nth(2));
        await seedSource(page, diagramId, "ab");
        // Keep the structural insertion in its own history step.
        await page.waitForTimeout(700);
        const depth = await page.evaluate(() => (globalThis as any).globalUndoRouter.undoDepth);

        const expectValues = async (firstText: string, source: string, lastText: string) => {
            await expect(first.locator(".item-text")).toHaveText(firstText, { timeout: 15000 });
            await expect.poll(() => readSource(page, diagramId), { timeout: 15000 }).toBe(source);
            await expect(last.locator(".item-text")).toHaveText(lastText, { timeout: 15000 });
        };

        await typeAtEnd(page, first, "1");
        await expectValues("first1", "ab", "last");
        // Opening the source (and closing it again below) adds no history step.
        await page.locator(`[data-item-id="${occurrenceId}"] [data-testid="diagram-block"]`).click();
        await page.keyboard.type("X");
        await expectValues("first1", "Xab", "last");
        await typeAtEnd(page, last, "2");
        await expectValues("first1", "Xab", "last2");
        expect(await page.evaluate(() => (globalThis as any).globalUndoRouter.undoDepth)).toBe(depth + 3);

        await page.keyboard.press("Control+z");
        await expectValues("first1", "Xab", "last");
        await page.keyboard.press("Control+z");
        await expectValues("first1", "ab", "last");
        await page.keyboard.press("Control+z");
        await expectValues("first", "ab", "last");

        await page.keyboard.press("Control+y");
        await expectValues("first1", "ab", "last");
        await page.keyboard.press("Control+y");
        await expectValues("first1", "Xab", "last");
        await page.keyboard.press("Control+y");
        await expectValues("first1", "Xab", "last2");
    });
});
