import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Items, Project } from "../../schema/app-schema";
import { createCalendar } from "../../services/calendar/calendarService";
import { resetPgliteForTests } from "../../services/yjstable/pgliteService";
import { resetTableEngineForTests } from "../../services/yjstable/tableEngine";
import CalendarView from "./CalendarView.svelte";

afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await resetTableEngineForTests();
});
afterAll(resetPgliteForTests);

const actions = ["delete dialog", "context menu", "move", "resize"] as const;

describe("Calendar refresh revokes pending entry actions", { timeout: 30000 }, () => {
    it.each(actions)("dismisses the stale %s and permits a fresh action", async action => {
        const projectId = `calendar-refresh-delete-${crypto.randomUUID()}`;
        const doc = new Y.Doc({ guid: projectId });
        const project = Project.fromDoc(doc);
        const page = new Items(doc, project.tree, "root").addNode("tester");
        const expired = page.items.addNode("tester");
        expired.text = "Expiring";
        const child = expired.items.addNode("tester");
        child.text = "Descendant";
        const current = page.items.addNode("tester");
        current.text = "Current";
        const now = new Date();
        const today = now.toISOString().slice(0, 10);
        expired.start = `${today}T10:00:00Z`;
        current.start = `${today}T12:00:00Z`;
        expired.duration = current.duration = "PT40M";
        // Install the clock before PGlite loads. The first 10-second tick is
        // the only change that makes the SQL predicate exclude the old row.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(now);
        const cutoff = new Date(now.getTime() + 5000).toISOString();
        const calendarId = createCalendar(project, {
            name: "Refresh delete",
            query:
                "SELECT id, text AS title, start_at, duration, all_day, 'outline_items' AS source_kind, id AS source_id "
                + `FROM outline_items WHERE text = 'Current' OR (text = 'Expiring' AND clock_timestamp() < TIMESTAMPTZ '${cutoff}')`,
            roleTitle: "title",
            roleStart: "start_at",
            roleAllDay: "all_day",
            roleDuration: "duration",
            timezone: "UTC",
            viewType: "day",
        });
        const component = render(CalendarView, { props: { project, projectId, calendarId } });
        const dialog = "calendar-delete-dialog";
        const menu = "calendar-entry-context-menu";
        const tooltip = "calendar-drag-tooltip";
        const pointer = { pointerId: 1, pointerType: "mouse", button: 0, clientY: 100 };
        const gesture = action === "move" || action === "resize";
        const target = (id: string) =>
            component.getByTestId(action === "resize"
                ? `calendar-entry-resize-outline_items:${id}`
                : `calendar-entry-outline_items:${id}`);
        const deleteButton = (id: string) => component.getByTestId(`calendar-entry-delete-outline_items:${id}`);
        try {
            await waitFor(() => expect(deleteButton(expired.key)).toBeTruthy(), { timeout: 15000 });
            expect(deleteButton(current.key)).toBeTruthy();
            if (action === "delete dialog") {
                await fireEvent.click(deleteButton(expired.key));
                expect(component.getByTestId(dialog).textContent).toContain("Expiring");
                expect((component.getByTestId("calendar-delete-source") as HTMLButtonElement).disabled).toBe(false);
                expect((component.getByTestId("calendar-delete-clear-field") as HTMLButtonElement).disabled).toBe(
                    false,
                );
            } else if (action === "context menu") {
                await fireEvent.contextMenu(component.getByTestId(`calendar-entry-outline_items:${expired.key}`));
                expect(component.getByTestId(menu).getAttribute("aria-label")).toBe("Actions for Expiring");
            } else {
                // JSDOM supplies pointer events. Tooltip measurement needs the missing ResizeObserver API.
                vi.stubGlobal("ResizeObserver", class {
                    observe() {}
                    unobserve() {}
                    disconnect() {}
                });
                await fireEvent.pointerDown(target(expired.key), pointer);
                await fireEvent.pointerMove(globalThis.window, { ...pointer, clientY: 112 });
                expect(component.getByTestId(tooltip)).toBeTruthy();
            }

            vi.useRealTimers();
            vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
            vi.setSystemTime(now);
            await fireEvent.input(component.getByRole("spinbutton"), { target: { value: "10" } });
            await fireEvent.click(component.getByRole("button", { name: "Save interval" }));
            expect(component.getByText("Auto refresh 10s")).toBeTruthy();
            const beforeTick = Y.encodeStateAsUpdate(doc);

            await vi.advanceTimersByTimeAsync(10000);
            await vi.waitFor(() => {
                expect(component.queryByText("Expiring")).toBeNull();
                expect(deleteButton(current.key)).toBeTruthy();
            }, { timeout: 5000 });
            expect(component.queryByTestId(dialog)).toBeNull();
            expect(component.queryByTestId(menu)).toBeNull();
            if (gesture) {
                expect(component.queryByTestId(tooltip)).toBeNull();
                await fireEvent.pointerMove(globalThis.window, { ...pointer, clientY: 124 });
                expect(component.queryByTestId(tooltip)).toBeNull();
                await fireEvent.pointerUp(globalThis.window, { ...pointer, clientY: 124 });
            }
            expect(Y.encodeStateAsUpdate(doc)).toEqual(beforeTick);
            expect([...page.items].map(item => item.key)).toContain(expired.key);
            expect(expired.start).toBe(`${today}T10:00:00Z`);
            expect(expired.duration).toBe("PT40M");
            expect([...expired.items].map(item => item.key)).toEqual([child.key]);

            if (gesture) {
                await fireEvent.pointerDown(target(current.key), pointer);
                await fireEvent.pointerMove(globalThis.window, { ...pointer, clientY: 124 });
                expect(component.getByTestId(tooltip)).toBeTruthy();
                await fireEvent.pointerUp(globalThis.window, { ...pointer, clientY: 124 });
                await vi.waitFor(() => {
                    expect(current.start).toBe(`${today}${action === "move" ? "T12:30:00.000Z" : "T12:00:00Z"}`);
                    expect(current.duration).toBe(action === "resize" ? "PT1H10M" : "PT40M");
                });
                expect(expired.start).toBe(`${today}T10:00:00Z`);
                expect(expired.duration).toBe("PT40M");
                return;
            }

            await fireEvent.click(deleteButton(current.key));
            expect(component.getByTestId(dialog).textContent).toContain("Current");
            await fireEvent.click(component.getByTestId("calendar-delete-source"));
            await vi.waitFor(() => {
                expect(component.queryByTestId(dialog)).toBeNull();
                expect([...page.items].map(item => item.key)).toEqual([expired.key]);
            });
            expect([...expired.items].map(item => item.key)).toEqual([child.key]);
        } finally {
            component.unmount();
            doc.destroy();
        }
    });
});
