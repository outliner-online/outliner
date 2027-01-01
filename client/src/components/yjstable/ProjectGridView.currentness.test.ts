import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterAll, afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import { gridSearchMatches, replaceGridMatch } from "../../lib/search/unifiedSearch";
import {
    createGrid,
    getGridHandles,
    removeGrid,
    setGridColumnWidth,
    setGridQuery,
} from "../../services/yjstable/gridDocs";
import { resetPgliteForTests } from "../../services/yjstable/pgliteService";
import { addRecord, createTable, getTableHandles, setSchemaText } from "../../services/yjstable/tableDocs";
import { resetTableEngineForTests } from "../../services/yjstable/tableEngine";
import ProjectGridView from "./ProjectGridView.svelte";

afterEach(async () => await resetTableEngineForTests());
afterAll(async () => await resetPgliteForTests());
const options = { caseSensitive: false, wholeWord: false, regex: false };

it(
    "revokes old matches and pending editors while newly initiated peer-refresh actions work",
    { timeout: 60000 },
    async () => {
        const projectDoc = new Y.Doc({ guid: "grid-currentness" });
        const id = createTable(projectDoc, "A", "a");
        const handles = getTableHandles(projectDoc, id)!;
        setSchemaText(handles, "CREATE TABLE a (id TEXT PRIMARY KEY, value TEXT)");
        addRecord(handles, { value: "needle" }, "same");
        const query = "SELECT id AS id, value AS value FROM a";
        const grid = getGridHandles(projectDoc, createGrid(projectDoc, { query }))!;
        const view = render(ProjectGridView, { props: { grid, projectDoc, placementId: "placement", pageId: "page" } });
        const cell = () => view.container.querySelector('td[data-col="value"]')!;
        const find = (text: string) => gridSearchMatches("page", text, options);
        await waitFor(() => expect(find("needle")[0]?.replaceable).toBe(true), { timeout: 30000 });
        const old = find("needle")[0];
        // The actual data lives in its Table Y.Doc, whose origin marks a remote edit.
        handles.doc.transact(() => handles.data.get("same")!.set("value", "current needle"), "peer");
        await waitFor(() => expect(cell()?.textContent).toContain("current needle"));
        await expect(replaceGridMatch(old, "needle", "stale", options)).resolves.toMatchObject({ applied: false });
        await waitFor(() => expect(find("needle")[0]?.replaceable).toBe(true));
        const fresh = find("needle")[0];
        await expect(replaceGridMatch(fresh, "needle", "updated", options)).resolves.toMatchObject({ applied: true });
        await waitFor(() => expect(handles.data.get("same")?.get("value")).toBe("current updated"));
        await waitFor(() => expect(cell()?.textContent).toContain("current updated"));
        await fireEvent.click(cell().querySelector("button")!);
        const editor = cell().querySelector("textarea")!;
        await fireEvent.input(editor, { target: { value: "pending" } });
        setGridQuery(grid, `${query} WHERE id = 'same'`);
        await waitFor(() =>
            expect(view.getByTestId("yjs-table-view").getAttribute("data-mutation-incarnation")).not.toContain(
                "unavailable",
            )
        );
        await fireEvent.keyDown(editor, { key: "Enter" });
        expect(handles.data.get("same")?.get("value")).toBe("current updated");
        setGridQuery(grid, "SELECT 1 AS value");
        setGridQuery(grid, query);
        await fireEvent.keyDown(editor, { key: "Enter" });
        expect(handles.data.get("same")?.get("value")).toBe("current updated");
        await waitFor(() => expect(find("updated")[0]?.replaceable).toBe(true));
        const beforeDeletion = find("updated")[0];
        removeGrid(projectDoc, grid.gridId);
        await expect(replaceGridMatch(beforeDeletion, "updated", "orphan write", options)).resolves.toMatchObject({
            applied: false,
        });
        expect(handles.data.get("same")?.get("value")).toBe("current updated");
        view.unmount();
        projectDoc.destroy();
    },
);

it("keeps the Width panel and reports a held INSERT refusal when editing is paused", { timeout: 30000 }, async () => {
    const projectDoc = new Y.Doc({ guid: "grid-read-only-transition" });
    const tableId = createTable(projectDoc, "Tasks", "tasks");
    const table = getTableHandles(projectDoc, tableId)!;
    setSchemaText(table, "CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT DEFAULT 'Task')");
    addRecord(table, { title: "First" }, "one");
    const grid = getGridHandles(projectDoc, createGrid(projectDoc, { query: "SELECT id, title FROM tasks" }))!;
    setGridColumnWidth(grid, "title", 180);
    const view = render(ProjectGridView, { props: { grid, projectDoc } });
    const held = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    globalThis.__GRID_INSERT_TEST_CONTROL__ = {
        beforeAcquire: id => {
            held.resolve(id);
            return release.promise;
        },
    };
    try {
        const addRow = await view.findByTestId("yjs-table-add-row", {}, { timeout: 15000 });
        await waitFor(() => expect(addRow).toBeEnabled());
        await fireEvent.click(view.getByTestId("yjs-table-toggle-ui"));
        const width = view.getByTestId("yjs-table-width-title");
        expect(width).toHaveValue(180);
        await fireEvent.input(width, { target: { value: "240" } });
        expect(width).toHaveValue(240);
        await fireEvent.click(addRow);
        expect(await held.promise).toBe(tableId);

        await view.rerender({ isReadOnly: true });
        expect(view.getByTestId("yjs-table-width-title")).toBe(width);
        expect(width).toBeDisabled();
        expect(width).toHaveValue(180);
        const before = Y.encodeStateAsUpdate(table.doc);
        const beforeHistory = table.undo.undoStack.length;
        release.resolve();
        await waitFor(() =>
            expect(view.getByTestId("yjs-grid-insert-status")).toHaveTextContent(/changed|unavailable|permission/)
        );
        expect(Y.encodeStateAsUpdate(table.doc)).toEqual(before);
        expect(table.undo.undoStack).toHaveLength(beforeHistory);

        await view.rerender({ isReadOnly: false });
        expect(view.getByTestId("yjs-table-width-title")).toBe(width);
        expect(width).toBeEnabled();
        expect(width).toHaveValue(180);
        await fireEvent.click(view.getByTestId("yjs-table-add-row"));
        await waitFor(() => expect(view.getByTestId("yjs-grid-insert-status")).toHaveTextContent("Added row to tasks"));
        expect(table.data.size).toBe(2);
    } finally {
        release.resolve();
        globalThis.__GRID_INSERT_TEST_CONTROL__ = undefined;
        view.unmount();
        projectDoc.destroy();
    }
});
