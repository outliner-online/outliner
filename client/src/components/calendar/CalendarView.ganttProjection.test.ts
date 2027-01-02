import { cleanup, configure, fireEvent, waitFor } from "@testing-library/svelte";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { updateCalendar } from "../../services/calendar/calendarService";
import { globalUndoRouter } from "../../services/undo/undoRouter.svelte";
import { resetPgliteForTests } from "../../services/yjstable/pgliteService";
import { addRecord, createTable, getTableHandles, setSchemaText } from "../../services/yjstable/tableDocs";
import { createTableEngineSession, resetTableEngineForTests } from "../../services/yjstable/tableEngine";
import { ganttCssObservation, ganttDom } from "../../tests/fixtures/calendarGanttDom";
import { mountGantt } from "../../tests/fixtures/calendarGanttProjection";

configure({ asyncUtilTimeout: 15000 });
afterEach(async () => {
    cleanup();
    await resetTableEngineForTests();
    globalUndoRouter.clear();
});
afterAll(resetPgliteForTests);

describe("production accepted ungrouped Gantt", () => {
    it.each(["items", "outline_items"])("refuses table rows claiming %s and shifts proven outline rows", async kind => {
        const f = mountGantt();
        const items = [f.parent, f.nested, f.grandchild];
        const start = items.map(item => item.start!);
        const tableId = createTable(f.doc, "Copied items", "items");
        const table = getTableHandles(f.doc, tableId)!;
        setSchemaText(table, `CREATE TABLE items (
            id TEXT PRIMARY KEY, parent_id TEXT, start_at TIMESTAMPTZ, all_day BOOLEAN, duration INTERVAL
        )`);
        items.forEach((item, index) =>
            addRecord(table, {
                parent_id: index > 0 ? items[index - 1].key : null,
                start_at: start[index],
                all_day: false,
                duration: "P1D",
            }, item.key)
        );
        const engine = createTableEngineSession({
            projectDoc: f.doc,
            projectId: f.doc.guid,
            connect: async () => ({ waitForInitialSync: async () => ({ synced: true }), dispose() {} }),
        });
        try {
            expect((await engine.resolveRelation("items"))?.evidence).toMatchObject({ kind: "table", id: tableId });
            const bar = () => f.view.getByTestId(`calendar-gantt-bar-${kind}:${f.parent.key}`);
            const query = (relation: "items" | "outline_items") =>
                `SELECT id, parent_id, '${relation}' AS title, all_day, duration, start_at AS start_value, `
                + `'${kind}' AS source_kind, id AS source_id FROM ${relation} `
                + `WHERE id IN (${items.map(item => `'${item.key}'`).join(", ")})`;
            updateCalendar(f.project, f.calendarId, { query: query("items") });
            await waitFor(() => expect(bar()).toHaveTextContent(/^items$/));
            expect(bar()).toHaveClass("rollup");
            const before = Y.encodeStateAsUpdate(f.doc);
            const tableBefore = Y.encodeStateAsUpdate(table.doc);
            await fireEvent.keyDown(bar(), { key: "ArrowRight" });
            expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
            expect(Y.encodeStateAsUpdate(table.doc)).toEqual(tableBefore);

            updateCalendar(f.project, f.calendarId, { query: query("outline_items") });
            await waitFor(() => expect(bar()).toHaveTextContent(/^outline_items$/));
            await fireEvent.keyDown(bar(), { key: "ArrowRight" });
            expect(items.map(item => item.start)).toEqual(
                start.map(value => new Date(Date.parse(value) + 86400000).toISOString()),
            );
            expect(Y.encodeStateAsUpdate(table.doc)).toEqual(tableBefore);
        } finally {
            engine.dispose();
        }
    }, 45000);

    it("refuses a roll-up over aliased due dates and shifts a supported start alias after refreshing", async () => {
        const f = mountGantt();
        const items = [f.parent, f.nested, f.grandchild];
        const start = items.map(item => item.start!);
        const due = start.map(value => new Date(Date.parse(value) + 2 * 86400000).toISOString());
        items.forEach((item, index) => item.due = due[index]);
        const refresh = f.view.getByRole("button", { name: "Refresh now" });
        const bar = () => f.view.getByTestId(`calendar-gantt-bar-outline_items:${f.parent.key}`);
        const query = (column: "due" | "start_at") =>
            `SELECT id, parent_id, '${column}' AS title, all_day, duration, ${column} AS start_value, `
            + "'outline_items' AS source_kind, id AS source_id FROM outline_items "
            + `WHERE id IN (${items.map(item => `'${item.key}'`).join(", ")})`;

        updateCalendar(f.project, f.calendarId, { query: query("due") });
        await waitFor(() => expect(bar()).toHaveTextContent("due"));
        await fireEvent.click(refresh);
        await waitFor(() => expect(refresh).toBeEnabled());
        expect(bar()).toHaveClass("rollup");
        const before = Y.encodeStateAsUpdate(f.doc);
        await fireEvent.keyDown(bar(), { key: "ArrowRight" });
        expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);

        updateCalendar(f.project, f.calendarId, { query: query("start_at") });
        await waitFor(() => expect(bar()).toHaveTextContent("start_at"));
        await fireEvent.keyDown(bar(), { key: "ArrowRight" });
        expect(items.map(item => item.start)).toEqual(
            start.map(value => new Date(Date.parse(value) + 86400000).toISOString()),
        );
        expect(items.map(item => item.due)).toEqual(due);
    }, 45000);

    it("matches literal hierarchy, recursive roll-ups, clipping, minimum width, points/due and local collapse",
        async () => {
            const f = mountGantt();
            await waitFor(() => expect(f.results.at(-1)?.ready).toBe(true));
            const latest = () => {
                const value = f.results.at(-1)!;
                if (!value.ready) throw Error(value.reason);
                return value.projection;
            };
            expect(ganttCssObservation(latest())).toEqual(ganttDom(f.view.container));
            expect(latest().content.filter(item => item.kind === "row").map(item => [item.title, item.depth])).toEqual([
                ["Parent", 0],
                ["Early", 1],
                ["Point", 1],
                ["Nested", 1],
                ["Grandchild", 2],
                ["Due", 1],
                ["Tiny", 0],
                ["Recurring", 0],
                ["Recurring", 0],
                ["Outside", 0],
            ]);
            const bar = (key: string) => f.view.getByTestId(`calendar-gantt-bar-outline_items:${key}`);
            expect(parseFloat(bar(f.parent.key).style.left)).toBe(0);
            expect(bar(f.parent.key).style.width).toBe("26.6667%");
            expect(parseFloat(bar(f.nested.key).style.left)).toBe(20);
            expect(bar(f.nested.key).style.width).toBe("6.66667%");
            expect(
                f.view.getByText("Tiny", { selector: ".label-text" }).closest(".gantt-row")!.querySelector<HTMLElement>(
                    ".gantt-bar",
                )!.style.width,
            ).toBe("0.5%");
            expect(
                f.view.getByText("Outside", { selector: ".label-text" }).closest(".gantt-row")!.querySelector<
                    HTMLElement
                >(".gantt-bar")!.style.width,
            ).toBe("0%");
            expect(latest().content.find(item => item.kind === "point")).toMatchObject({
                title: "● Point",
                left: 13.333333333333334,
            });
            expect(latest().content.filter(item => item.kind === "due").map(item => item.left)).toEqual([
                36.666666666666664,
                33.33333333333333,
            ]);
            expect(latest().labels.slice(4, 7)).toEqual(["Apr 1", "Apr 2", "Apr 3"]);
            expect(Object.isFrozen(latest().content[0])).toBe(true);
            expect(latest().content.find(item => item.kind === "bar" && item.title === "Parent")?.width).toBeCloseTo(
                80 / 3,
                12,
            );
            const before = latest();
            let writes = 0;
            const observe = () => {
                writes++;
            };
            f.map.observeDeep(observe);
            try {
                await fireEvent.click(f.view.getByTestId(`calendar-gantt-collapse-outline_items:${f.parent.key}`));
                await waitFor(() => expect(latest().content.filter(item => item.kind === "row")).toHaveLength(5));
                expect(ganttCssObservation(latest())).toEqual(ganttDom(f.view.container));
                expect(latest().content.find(item => item.kind === "row")).toMatchObject({
                    title: "Parent",
                    collapsed: true,
                });
                expect(bar(f.parent.key).style.width).toBe("26.6667%");
                await fireEvent.click(f.view.getByTestId(`calendar-gantt-collapse-outline_items:${f.parent.key}`));
                await waitFor(() => expect(latest()).toEqual(before));
                expect(ganttCssObservation(latest())).toEqual(ganttDom(f.view.container));
                expect(writes).toBe(0);
                expect(f.context.collapsedEntryKeys).toEqual([]);
            } finally {
                f.map.unobserveDeep(observe);
            }
        }, 45000);
});
