import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { TestHelpers } from "./testHelpers";

export async function mountRefreshProbe(page: Page, info: TestInfo) {
    const project = await TestHelpers.seedProjectAndNavigate(page, info, ["Source A", "Source B"]);
    await page.clock.install();
    await page.addScriptTag({ type: "module", url: "/src/tests/fixtures/select-refresh.mjs" });
    await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe));
    return project;
}

export async function enableRefresh(page: Page) {
    const controls = page.getByTestId("select-refresh");
    await expect(controls.locator("time")).toBeVisible({ timeout: 30000 });
    await controls.getByRole("spinbutton").fill("10");
    await controls.getByRole("button", { name: "Save interval", exact: true }).click();
    await expect(controls).toContainText("Auto refresh 10s");
}

export async function startCalendarGesture(page: Page, target: Locator) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    expect(box).not.toBeNull();
    const x = box!.x + box!.width / 2;
    const y = box!.y + box!.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 12);
    return { x, y };
}

export async function holdGridEdit(page: Page, editor: Locator) {
    await page.evaluate(() => {
        const root = globalThis as any;
        root.__GRID_RELATION_TEST_CONTROL__ = {
            beforeResolve: (name: string) => new Promise<void>(resolve => {
                root.refreshProbe.heldWrite = name;
                root.refreshProbe.releaseWrite = resolve;
            }),
        };
    });
    await editor.fill("Stale edit");
    await editor.press("Enter");
    await expect.poll(() => page.evaluate(() => (globalThis as any).refreshProbe.heldWrite)).toBe("outline_items");
    return async () => {
        await page.evaluate(() => {
            const root = globalThis as any;
            root.__GRID_RELATION_TEST_CONTROL__ = undefined;
            root.refreshProbe.releaseWrite();
        });
        await expect(page.getByTestId("grid-edit-status")).toContainText("Edit refused");
    };
}

export async function startKanbanLaneDrag(page: Page, board: Locator) {
    const card = board.locator("article.card").filter({ hasText: "Source A" });
    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    await card.getByRole("button", { name: "Move card" }).dispatchEvent("dragstart", { dataTransfer });
    await expect(board).toContainText("Card change pending");
    return async () => {
        const destination = board.locator("section.lane").filter({ hasText: "Source B" });
        await destination.dispatchEvent("dragover", { dataTransfer });
        await destination.dispatchEvent("drop", { dataTransfer });
        await expect(board.getByTestId("kanban-operation-message")).toHaveText("That lane is no longer available.");
        await dataTransfer.dispose();
    };
}

export function readRefreshSources(page: Page) {
    return page.evaluate(() =>
        (globalThis as any).refreshProbe.sourceState() as {
            doc: number[];
            tableDoc?: number[];
            writes: number;
            sources: { text: string; start: string; duration: string; tags?: string[]; }[];
        }
    );
}
