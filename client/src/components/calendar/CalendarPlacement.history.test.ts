import { Project } from "$shared/app-schema";
import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterAll, afterEach, expect, it } from "vitest";
import * as Y from "yjs";
import {
    createCalendar,
    ensureCalendarUndoManager,
    getCalendar,
    updateCalendar,
} from "../../services/calendar/calendarService";
import { bindProjectHistoryAuthorization } from "../../services/undo/projectHistoryAuthorization";
import { globalUndoRouter } from "../../services/undo/undoRouter.svelte";
import { resetPgliteForTests } from "../../services/yjstable/pgliteService";
import { resetTableEngineForTests } from "../../services/yjstable/tableEngine";
import { yjsStore } from "../../stores/yjsStore.svelte";
import CalendarPlacement from "./CalendarPlacement.svelte";

afterEach(async () => {
    globalUndoRouter.clear();
    await resetTableEngineForTests();
});
afterAll(resetPgliteForTests);

it("retains Calendar history on placement unmount and releases it when the Project document is destroyed", async () => {
    const project = Project.createInstance("Calendar owner");
    const { ydoc } = project;
    const other = Project.createInstance("Other owner");
    const previousSyncError = yjsStore.syncError;
    yjsStore.syncError = null;
    const depth = () => [globalUndoRouter.undoDepth, globalUndoRouter.redoDepth];
    try {
        const otherCalendar = createCalendar(other, { name: "Other calendar" });
        const calendarId = createCalendar(project, { name: "Source" });
        const manager = ensureCalendarUndoManager(project);
        bindProjectHistoryAuthorization(ydoc, () => yjsStore.syncError !== "denied");
        const view = render(CalendarPlacement, { props: { project, projectId: ydoc.guid, calendarId } });
        const name = () => getCalendar(project, calendarId)?.name;
        try {
            expect(view.getByTestId("calendar-name")).toHaveTextContent("Source");
            manager.stopCapturing();
            updateCalendar(project, calendarId, { name: "Edited" });
            expect(depth()).toEqual([3, 0]);
            globalUndoRouter.undo();
            expect(name()).toBe("Source");
            expect(depth()).toEqual([2, 1]);

            yjsStore.syncError = "denied";
            await tick();
            expect(view.queryByTestId("calendar-view")).toBeNull();
            expect(ydoc.isDestroyed).toBe(false);
            expect(depth()).toEqual([2, 1]);
            expect(ensureCalendarUndoManager(project)).toBe(manager);
            const before = Y.encodeStateAsUpdate(ydoc);
            globalUndoRouter.undo();
            globalUndoRouter.redo();
            expect(Y.encodeStateAsUpdate(ydoc)).toEqual(before);
            expect(depth()).toEqual([2, 1]);

            yjsStore.syncError = null;
            await tick();
            expect(view.getByTestId("calendar-name")).toHaveTextContent("Source");
            globalUndoRouter.redo();
            expect(name()).toBe("Edited");
            expect(depth()).toEqual([3, 0]);
            globalUndoRouter.undo();
            expect(name()).toBe("Source");
        } finally {
            view.unmount();
        }

        expect(depth()).toEqual([2, 1]);
        ydoc.destroy();
        expect(depth()).toEqual([1, 0]);
        globalUndoRouter.undo();
        expect(getCalendar(other, otherCalendar)).toBeUndefined();
        expect(depth()).toEqual([0, 1]);
    } finally {
        yjsStore.syncError = previousSyncError;
        if (!ydoc.isDestroyed) ydoc.destroy();
        other.ydoc.destroy();
    }
});
