import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Items, Project } from "../../schema/app-schema";
import { createCalendar, updateCalendar } from "../../services/calendar/calendarService";
import { enqueueWrite, resetPgliteForTests } from "../../services/yjstable/pgliteService";
import { SelectRefresh } from "../../services/yjstable/selectRefresh.svelte";
import { resetTableEngineForTests } from "../../services/yjstable/tableEngine";
import CalendarView from "./CalendarView.svelte";

afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await resetTableEngineForTests();
});
afterAll(resetPgliteForTests);

it.each(["gantt", "month"] as const)("opens the %s grid with current rows before allowing its first drag",
    async mode => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
        const project = Project.createInstance("Calendar");
        const page = new Items(project.ydoc, project.tree, "root").addNode("owner");
        const item = page.items.addNode("owner");
        const gantt = mode === "gantt";
        item.text = "Meeting";
        item.start = gantt ? "2026-10-31" : "2026-10-31T09:00:00.000Z";
        item.allDay = gantt;
        item.duration = "P1D";
        const calendarId = createCalendar(project, {
            name: "Switchable Calendar",
            query: "SELECT text AS title, start_at, start_on, all_day, duration, "
                + "'outline_items' AS source_kind, id AS source_id FROM outline_items",
            roleTitle: "title",
            roleStart: gantt ? "start_on" : "start_at",
            roleAllDay: "all_day",
            roleDuration: "duration",
            timezone: "UTC",
            weekStart: 0,
            viewType: "day",
            ganttScale: "day",
        });
        const view = render(CalendarView, { props: { project, projectId: project.ydoc.guid, calendarId } });
        const held = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const gridID = gantt ? "calendar-gantt-chart" : "calendar-month-grid";
        try {
            const refresh = view.getByRole("button", { name: "Refresh now" });
            await waitFor(() => expect(refresh).toBeEnabled(), { timeout: 15000 });
            expect(view.getByText("Auto refresh off")).toBeVisible();
            const blocker = enqueueWrite(async () => {
                entered.resolve();
                await held.promise;
            });
            await entered.promise;

            updateCalendar(project, calendarId, { viewType: mode });
            await waitFor(() => expect(refresh).toBeDisabled());
            expect(view.queryByTestId(gridID)).toBeNull();
            expect(view.getByText("Loading calendar view…")).toBeVisible();

            held.resolve();
            await blocker;
            await waitFor(() => expect(view.getByTestId(gridID)).toBeVisible());
            const tooltip = "calendar-drag-tooltip";
            if (gantt) {
                // JSDOM has no pointer capture or layout. Supply the native interfaces used by the chart.
                vi.stubGlobal("ResizeObserver", class {
                    observe() {}
                    unobserve() {}
                    disconnect() {}
                });
                const bar = view.getByTestId(`calendar-gantt-bar-outline_items:${item.key}`);
                Object.defineProperty(bar, "setPointerCapture", { value: vi.fn() });
                vi.spyOn(bar.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 30));
                const pointer = { pointerId: 1, pointerType: "mouse", button: 0, clientY: 100 };
                await fireEvent.pointerDown(bar, { ...pointer, clientX: 100 });
                await fireEvent.pointerMove(window, { ...pointer, clientX: 130 });
                expect(view.getByTestId(tooltip)).toHaveTextContent(/^Sun, Nov 1$/);
                await fireEvent.pointerUp(window, { ...pointer, clientX: 130 });
                await waitFor(() => expect(item.start).toBe("2026-11-01"));
            } else {
                const chip = view.getByTestId(`calendar-entry-outline_items:${item.key}`);
                const target = view.getByTestId("calendar-month-cell-33");
                expect(chip.closest("[data-testid^='calendar-month-cell-']")).toHaveAttribute("data-testid",
                    "calendar-month-cell-34");
                await fireEvent.dragStart(chip);
                await fireEvent.dragOver(target);
                expect(view.getByTestId(tooltip)).toHaveTextContent("Fri, Oct 30");
                await fireEvent.drop(target);
                await waitFor(() => expect(item.start).toBe("2026-10-30T09:00:00.000Z"));
            }
            expect(view.queryByTestId(tooltip)).toBeNull();
            expect(view.getByText("Auto refresh off")).toBeVisible();
        } finally {
            held.resolve();
            view.unmount();
            project.ydoc.destroy();
        }
    }, 30000);

it("keeps the default refresh interval off after a successful read", async () => {
    vi.useFakeTimers();
    const policy = new SelectRefresh();
    const run = vi.fn();
    const unmount = policy.mount(run);
    try {
        policy.settle();
        expect(policy.seconds).toBeUndefined();
        await vi.advanceTimersByTimeAsync(31000);
        expect(run).not.toHaveBeenCalled();
        policy.manual();
        expect(run).toHaveBeenCalledTimes(1);
    } finally {
        unmount();
    }
});

it("revokes an open entry menu until the replacement view accepts its rows", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    const project = Project.createInstance("Calendar");
    const page = new Items(project.ydoc, project.tree, "root").addNode("owner");
    const item = page.items.addNode("owner");
    item.text = "Meeting";
    item.start = "2026-10-31T09:00:00.000Z";
    const child = item.items.addNode("owner");
    child.text = "Descendant";
    const calendarId = createCalendar(project, {
        name: "Switchable Calendar",
        query: "SELECT text AS title, start_at, 'outline_items' AS source_kind, id AS source_id FROM outline_items",
        roleTitle: "title",
        roleStart: "start_at",
        timezone: "UTC",
        viewType: "day",
    });
    const view = render(CalendarView, { props: { project, projectId: project.ydoc.guid, calendarId } });
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const menuDelete = "calendar-entry-context-delete";
    const deleteSource = "calendar-delete-source";
    const row = `calendar-entry-outline_items:${item.key}`;
    try {
        const entry = await view.findByTestId(row, undefined, { timeout: 15000 });
        await fireEvent.contextMenu(entry);
        expect(view.getByTestId(menuDelete)).toBeEnabled();

        const blocker = enqueueWrite(async () => {
            entered.resolve();
            await held.promise;
        });
        await entered.promise;
        updateCalendar(project, calendarId, { viewType: "month" });
        const afterViewChange = Y.encodeStateAsUpdate(project.ydoc);
        await waitFor(() => expect(view.getByText("Loading calendar view…")).toBeVisible());

        const staleDelete = view.queryByTestId(menuDelete);
        if (staleDelete) await fireEvent.click(staleDelete);
        const staleConfirmation = view.queryByTestId(deleteSource);
        if (staleConfirmation) await fireEvent.click(staleConfirmation);
        expect(Y.encodeStateAsUpdate(project.ydoc)).toEqual(afterViewChange);
        expect([...item.items].map(node => node.key)).toEqual([child.key]);
        expect(staleConfirmation).toBeNull();
        expect(staleDelete).toBeNull();

        held.resolve();
        await blocker;
        await fireEvent.contextMenu(await view.findByTestId(row));
        await fireEvent.click(view.getByTestId(menuDelete));
        await fireEvent.click(view.getByTestId(deleteSource));
        await waitFor(() => expect([...page.items]).toHaveLength(0));
    } finally {
        held.resolve();
        view.unmount();
        project.ydoc.destroy();
    }
}, 30000);

it.each(["scale", "next", "prev", "today"] as const)("keeps visible Gantt bars read-only while %s replaces the SELECT",
    async transition => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
        const project = Project.createInstance("Calendar");
        const page = new Items(project.ydoc, project.tree, "root").addNode("owner");
        const expiring = page.items.addNode("owner");
        const current = page.items.addNode("owner");
        expiring.text = "Old range only";
        current.text = "Current";
        expiring.start = current.start = "2026-11-02";
        expiring.allDay = current.allDay = true;
        expiring.duration = current.duration = "P1D";
        const oldRange = transition === "scale"
            ? "current_setting('view.range_end')::timestamptz > TIMESTAMPTZ '2026-12-01'"
            : "current_setting('view.range_start')::timestamptz = TIMESTAMPTZ '2026-10-31'";
        const calendarId = createCalendar(project, {
            name: "Range-sensitive Gantt",
            query: "SELECT text AS title, start_on, all_day, duration, "
                + "'outline_items' AS source_kind, id AS source_id FROM outline_items "
                + `WHERE text = 'Current' OR ${oldRange}`,
            roleTitle: "title",
            roleStart: "start_on",
            roleAllDay: "all_day",
            roleDuration: "duration",
            timezone: "UTC",
            viewType: "gantt",
            ganttScale: transition === "scale" ? "quarter" : "day",
        });
        const view = render(CalendarView, { props: { project, projectId: project.ydoc.guid, calendarId } });
        const held = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const staleBar = `calendar-gantt-bar-outline_items:${expiring.key}`;
        const currentBar = `calendar-gantt-bar-outline_items:${current.key}`;
        const menuDelete = "calendar-entry-context-delete";
        const deleteSource = "calendar-delete-source";
        try {
            const firstBar = await view.findByTestId(staleBar, undefined, { timeout: 15000 });
            expect(firstBar).not.toHaveClass("not-writable");
            expect(view.getByText("Auto refresh off")).toBeVisible();

            const blocker = enqueueWrite(async () => {
                entered.resolve();
                await held.promise;
            });
            await entered.promise;
            const beforeNavigation = Y.encodeStateAsUpdate(project.ydoc);
            if (transition === "scale") {
                await fireEvent.change(view.getByTestId("calendar-gantt-scale"), { target: { value: "day" } });
            } else {
                if (transition === "today") vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
                await fireEvent.click(view.getByTestId(`calendar-nav-${transition}`));
                expect(Y.encodeStateAsUpdate(project.ydoc)).toEqual(beforeNavigation);
            }
            const beforeStaleAction = Y.encodeStateAsUpdate(project.ydoc);
            expect(view.getByRole("button", { name: "Refresh now" })).toBeDisabled();
            const visibleOldBar = view.getByTestId(staleBar);
            await fireEvent.contextMenu(visibleOldBar);
            const staleDelete = view.queryByTestId(menuDelete);
            if (staleDelete) await fireEvent.click(staleDelete);
            const staleConfirmation = view.queryByTestId(deleteSource);
            if (staleConfirmation) await fireEvent.click(staleConfirmation);
            expect(Y.encodeStateAsUpdate(project.ydoc)).toEqual(beforeStaleAction);
            expect(staleConfirmation).toBeNull();
            expect(staleDelete).toBeNull();
            expect(visibleOldBar).toHaveClass("not-writable");

            held.resolve();
            await blocker;
            await waitFor(() => expect(view.queryByTestId(staleBar)).toBeNull());
            await fireEvent.contextMenu(view.getByTestId(currentBar));
            await fireEvent.click(view.getByTestId(menuDelete));
            await fireEvent.click(view.getByTestId(deleteSource));
            await waitFor(() => expect([...page.items].map(item => item.key)).toEqual([expiring.key]));
        } finally {
            held.resolve();
            view.unmount();
            project.ydoc.destroy();
        }
    }, 30000);
