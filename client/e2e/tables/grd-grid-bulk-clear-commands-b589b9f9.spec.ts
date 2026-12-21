import { openInsert } from "../utils/pageCommands";
/** @feature FTR-b589b9f9 */
import { expect, type Locator, type Page, test } from "@playwright/test";
import { readGridProjectState } from "../utils/crossProjectGridHelpers";
import { selectAndFocusCell } from "../utils/gridKeyboardFixture";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";
registerCoverageHooks();

/** Inserts a private "blank" preset Table+Grid (title text, done checkbox) on the first item, never touching the shared demo project. */
async function createBlankTableGrid(page: Page): Promise<Locator> {
    await page.locator(".outliner-item").first().click();
    await page.waitForTimeout(300);
    await openInsert(page);
    const addDatabaseBtn = page.getByRole("button", { name: "Add Database", exact: true });
    await expect(addDatabaseBtn).toBeVisible({ timeout: 10000 });
    await addDatabaseBtn.click();
    const createPanel = page.getByTestId("yjs-table-create-panel").first();
    await expect(createPanel).toBeVisible({ timeout: 10000 });
    await createPanel.getByTestId("yjs-table-name-input").fill("BulkTest");
    // The create panel defaults to the "Tasks" preset (no boolean column);
    // this file needs the "Table" (blank) preset's `title`/`done` columns.
    await createPanel.getByTestId("yjs-table-preset-select").selectOption("blank");
    await createPanel.getByTestId("yjs-table-create").click();
    const grid = page.getByTestId("yjs-table-grid").first();
    await expect(grid.locator("th", { hasText: "title" })).toBeVisible({ timeout: 15000 });
    return grid;
}

/** Adds one row and gives it a distinctive title, via the row appended at the bottom. */
async function addRowWithTitle(page: Page, grid: Locator, title: string): Promise<void> {
    const countBefore = await grid.locator("tbody tr").count();
    await page.getByTestId("yjs-table-add-row").first().click();
    await expect(grid.locator("tbody tr")).toHaveCount(countBefore + 1, { timeout: 10000 });
    const row = grid.locator("tbody tr").last();
    await row.locator("td[data-col='title']").locator("button").click();
    await row.locator("td[data-col='title']").locator("textarea").fill(title);
    await page.keyboard.press("Enter");
    await expect(row.locator("td[data-col='title']").locator("button")).toHaveText(title, { timeout: 10000 });
}

test.describe("Grid selection-aware Delete/Backspace clears cells (FTR-b589b9f9)", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["Bulk Grid Test"]);
        await expect(page.locator(".outliner-item").first()).toBeVisible({ timeout: 10000 });
    });

    test("Delete clears a cell/range selection's writable contents instead of removing the records", async ({ page }) => {
        const grid = await createBlankTableGrid(page);
        await addRowWithTitle(page, grid, "Alpha");
        await addRowWithTitle(page, grid, "Beta");
        const rows = grid.locator("tbody tr");
        const checkedId = await rows.first().getAttribute("data-record-id");
        expect(checkedId).toBeTruthy();
        const done = grid.getByLabel(`done for ${checkedId}`, { exact: true });
        await done.check();
        await expect(done).toBeChecked();
        // Native checkbox state can change before its guarded write completes.
        await expect.poll(
            async () => (await readGridProjectState(page)).tables[0].data[checkedId!]?.done,
            { timeout: 10000 },
        ).toBe(true);

        // The blank preset has no ORDER BY. Capture the actual order after the
        // checkbox edit, then compare records by durable identity, not position.
        const ids = await rows.evaluateAll(elements => elements.map(el => el.getAttribute("data-record-id")!));
        expect(ids).toHaveLength(2);
        expect(ids.every(Boolean)).toBe(true);
        expect(new Set(ids).size).toBe(2);
        const [before] = (await readGridProjectState(page)).tables;
        expect(Object.keys(before.data).sort()).toEqual([...ids].sort());
        expect(ids.map(id => before.data[id].id)).toEqual(ids);
        expect(ids.map(id => before.data[id].title).sort()).toEqual(["Alpha", "Beta"]);
        expect(before.data[checkedId!].done).toBe(true);

        // grid-active can render before requestAnimationFrame restores native
        // focus after Escape. A key sent in that gap goes to the document body.
        const firstCell = rows.first().locator("td[data-col='title']");
        await expect(firstCell).toHaveAttribute("data-record-id", ids[0]);
        await selectAndFocusCell(firstCell);
        const keys = await grid.getByRole("grid").evaluateHandle(table => {
            const events: { key: string; focused: boolean; tag: string; id?: string; column?: string; }[] = [];
            const observe = (event: Event) => {
                if (!(event instanceof KeyboardEvent) || !event.isTrusted || !event.shiftKey) return;
                if (!(event.target instanceof HTMLElement)) return;
                const cell = event.target.closest("td");
                events.push({
                    key: event.key,
                    focused: event.target === document.activeElement,
                    tag: event.target.tagName,
                    id: cell?.dataset.recordId,
                    column: cell?.dataset.col,
                });
            };
            table.addEventListener("keydown", observe);
            return { events, stop: () => table.removeEventListener("keydown", observe) };
        });

        await page.keyboard.down("Shift");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.up("Shift");
        const received = await keys.evaluate(trace => {
            trace.stop();
            return trace.events;
        });
        await keys.dispose();
        console.log("Grid keydown after Escape:", JSON.stringify(received));
        await expect.poll(
            () =>
                grid.locator("td.grid-selected").evaluateAll(cells =>
                    cells.map(cell => [cell.getAttribute("data-record-id"), cell.getAttribute("data-col")])
                ),
            { timeout: 10000, message: "Select exactly the two original title cells before Delete" },
        )
            .toEqual(ids.map(id => [id, "title"]));
        expect(received).toEqual(["Shift", "ArrowDown"].map(key => ({
            key,
            focused: true,
            tag: "BUTTON",
            id: ids[0],
            column: "title",
        })));

        await page.keyboard.press("Delete");

        await expect(rows).toHaveCount(2);
        await expect(rows.locator("td[data-col='title'] button")).toHaveText(["", ""], { timeout: 15000 });
        const table = (await readGridProjectState(page)).tables.find(t => t.id === before.id)!;
        expect(Object.keys(table.data).sort(), "Delete must preserve both original record IDs").toEqual(
            [...ids].sort(),
        );
        for (const id of ids) {
            expect(table.data[id].id).toBe(id);
            expect(table.data[id].title, "A required title clears to an empty string").toBe("");
            expect(table.data[id].done, "Delete must leave unselected checkboxes unchanged").toBe(before.data[id].done);
        }
    });

    test("Backspace clears an entire selected column, leaving other columns untouched", async ({ page }) => {
        const grid = await createBlankTableGrid(page);
        await addRowWithTitle(page, grid, "Alpha");
        await addRowWithTitle(page, grid, "Beta");
        await addRowWithTitle(page, grid, "Gamma");

        const titleHeader = grid.locator("th[role='columnheader']", { hasText: "title" });
        await titleHeader.click();
        await expect(titleHeader).toHaveClass(/header-selected/);

        await page.keyboard.press("Backspace");

        const titleButtons = grid.locator("tbody tr td[data-col='title'] button");
        for (const button of await titleButtons.all()) {
            await expect(button).toHaveText("", { timeout: 15000 });
        }
        // A different column was never part of the selection.
        for (const checkbox of await grid.locator("tbody tr td[data-col='done'] input").all()) {
            await expect(checkbox).not.toBeChecked();
        }
    });

    test("Delete on a select-all selection clears cells but never removes every record", async ({ page }) => {
        const grid = await createBlankTableGrid(page);
        await addRowWithTitle(page, grid, "Alpha");
        await addRowWithTitle(page, grid, "Beta");

        const corner = grid.getByRole("columnheader", { name: "Select current query result" });
        await corner.click();
        await expect(corner).toHaveAttribute("aria-selected", "true");

        await page.keyboard.press("Delete");

        await expect(grid.locator("tbody tr")).toHaveCount(2, { timeout: 15000 });
        const titleButtons = grid.locator("tbody tr td[data-col='title'] button");
        for (const button of await titleButtons.all()) {
            await expect(button).toHaveText("", { timeout: 15000 });
        }
    });
});
