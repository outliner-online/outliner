import { fireEvent, render, waitFor, within } from "@testing-library/svelte";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Items, Project } from "../../schema/app-schema";
import { createCalendar, updateCalendar } from "../../services/calendar/calendarService";
import { ITEMS_RELATION_NAME } from "../../services/yjstable/itemsRelation";
import { enqueueWrite, getPglite, resetPgliteForTests } from "../../services/yjstable/pgliteService";
import { createTableEngineSession, resetTableEngineForTests } from "../../services/yjstable/tableEngine";
import { REQUERY_DEBOUNCE_MS } from "../../services/yjstable/tableSyncAdapter";
import CalendarView from "./CalendarView.svelte";

const actions = ["move", "resize", "replace lane", "append lane", "delete item", "clear date"] as const;
type Action = typeof actions[number];
const savedQuery =
    "SELECT text AS title, id AS source_id, 'outline_items' AS source_kind, start_at, all_day, duration, tags "
    + "FROM outline_items";

async function fixture(isReadOnly = false) {
    const projectId = `calendar-pending-${crypto.randomUUID()}`;
    const doc = new Y.Doc({ guid: projectId });
    const project = Project.fromDoc(doc);
    const page = new Items(doc, project.tree, "root").addNode("tester");
    const day = new Date().toISOString().slice(0, 10);
    function addItem(title: string, hour: string) {
        const item = page.items.addNode("tester");
        item.text = title;
        item.start = `${day}T${hour}:00:00.000Z`;
        item.duration = "PT40M";
        item.tags = ["work"];
        return item;
    }
    const old = addItem("Original", "10");
    const current = addItem("Current", "12");
    const child = old.items.addNode("tester");
    child.text = "Descendant";
    const calendarId = createCalendar(project, {
        name: "Pending actions",
        query: savedQuery,
        roleTitle: "title",
        roleStart: "start_at",
        roleDuration: "duration",
        roleAllDay: "all_day",
        groupAxes: ["tags"],
        laneOrder: ["work", "urgent"],
        showEmptyLanes: true,
        timezone: "UTC",
        viewType: "day",
    });
    const observer = createTableEngineSession({ projectDoc: doc, projectId });
    const provider = (await observer.resolveRelation(ITEMS_RELATION_NAME))!;
    const view = render(CalendarView, { props: { project, projectId, calendarId, isReadOnly } });
    const refresh = view.getByRole("button", { name: "Refresh now" });
    const entry = (id: string) =>
        within(view.getByTestId("calendar-lane-work")).getByTestId(`calendar-entry-outline_items:${id}`);
    return {
        doc,
        view,
        old,
        current,
        child,
        provider,
        refresh,
        entry,
        page,
        replaceQuery() {
            updateCalendar(project, calendarId, {
                query: savedQuery.replace("text AS title", "'Replacement' AS title"),
            });
        },
        dispose() {
            view.unmount();
            observer.dispose();
            doc.destroy();
        },
    };
}

async function submit(f: Awaited<ReturnType<typeof fixture>>, action: Action, id: string) {
    if (action === "move") {
        await fireEvent.keyDown(f.entry(id).querySelector(".entry-title")!, { key: "ArrowDown" });
    } else if (action === "resize") {
        await fireEvent.keyDown(f.view.getByTestId(`calendar-entry-resize-outline_items:${id}`), { key: "ArrowDown" });
    } else if (action === "replace lane" || action === "append lane") {
        await fireEvent.dragStart(f.view.getByTestId(`calendar-entry-lane-handle-outline_items:${id}`));
        await fireEvent(
            f.view.getByTestId("calendar-lane-urgent"),
            new MouseEvent("drop", { bubbles: true, ctrlKey: action === "append lane" }),
        );
    } else {
        await fireEvent.click(f.view.getByTestId(`calendar-entry-delete-outline_items:${id}`));
        await fireEvent.click(f.view.getByTestId(
            action === "delete item" ? "calendar-delete-source" : "calendar-delete-clear-field",
        ));
    }
}

afterEach(resetTableEngineForTests);
afterAll(resetPgliteForTests);

describe("Calendar refresh fences submitted writes", { timeout: 30000 }, () => {
    it.each(actions)("refuses a pending %s after refresh accepts the same rows again", async action => {
        const f = await fixture();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const originalMaterialize = f.provider.materialize;
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            const before = Y.encodeStateAsUpdate(f.doc);
            const oldStart = f.old.start;
            const newStart = f.current.start!;
            const originalTop = f.entry(f.old.key).style.top;
            const originalHeight = f.entry(f.old.key).style.height;
            const urgent = within(f.view.getByTestId("calendar-lane-urgent"));
            const oldEntryId = `calendar-entry-outline_items:${f.old.key}`;
            // Pause only the submitted write's lookup on the real shared provider.
            f.provider.materialize = async () => {
                f.provider.materialize = originalMaterialize;
                entered.resolve();
                await release.promise;
                return originalMaterialize.call(f.provider);
            };
            await submit(f, action, f.old.key);
            await entered.promise;
            if (action === "move") expect(f.entry(f.old.key).style.top).not.toBe(originalTop);
            if (action === "resize") expect(f.entry(f.old.key).style.height).not.toBe(originalHeight);
            if (action.endsWith("lane")) expect(urgent.getByTestId(oldEntryId)).toBeInTheDocument();
            expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
            await fireEvent.click(f.refresh);
            await waitFor(() => expect(f.refresh).toBeEnabled());
            expect(f.entry(f.old.key).style.top).toBe(originalTop);
            expect(f.entry(f.old.key).style.height).toBe(originalHeight);
            expect(urgent.queryByTestId(oldEntryId)).toBeNull();
            expect(f.view.queryByTestId("calendar-stale-result")).toBeNull();
            expect(f.view.queryByTestId("calendar-delete-dialog")).toBeNull();

            release.resolve();
            // The provider call begins with a synchronous Yjs transaction. Drain the
            // released lookup's microtasks even when the delete dialog has unmounted.
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);

            await submit(f, action, f.current.key);
            await waitFor(() => {
                switch (action) {
                    case "move":
                        expect(f.current.start).toBe(new Date(Date.parse(newStart) + 15 * 60000).toISOString());
                        break;
                    case "resize":
                        expect(f.current.duration).toBe("PT55M");
                        break;
                    case "replace lane":
                        expect(f.current.tags).toEqual(["urgent"]);
                        break;
                    case "append lane":
                        expect(f.current.tags).toEqual(["work", "urgent"]);
                        break;
                    case "delete item":
                        expect([...f.page.items].map(item => item.key)).toEqual([f.old.key]);
                        break;
                    case "clear date":
                        expect(f.current.start).toBeUndefined();
                        break;
                }
            });
            expect(f.old.start).toBe(oldStart);
            expect(f.old.duration).toBe("PT40M");
            expect(f.old.tags).toEqual(["work"]);
            expect([...f.old.items].map(item => item.key)).toEqual([f.child.key]);
        } finally {
            release.resolve();
            f.provider.materialize = originalMaterialize;
            f.dispose();
        }
    });

    it("allows read-only refresh without exposing delete or lane authority", async () => {
        const f = await fixture(true);
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            const before = Y.encodeStateAsUpdate(f.doc);
            await fireEvent.click(f.refresh);
            await waitFor(() => expect(f.refresh).toBeEnabled());
            const row = f.entry(f.old.key);
            expect(f.view.queryByTestId(`calendar-entry-delete-outline_items:${f.old.key}`)).toBeNull();
            expect(f.view.queryByTestId(`calendar-entry-lane-handle-outline_items:${f.old.key}`)).toBeNull();
            await fireEvent.contextMenu(row);
            await fireEvent.keyDown(row.querySelector(".entry-title")!, { key: "Delete" });
            expect(f.view.queryByTestId("calendar-entry-context-menu")).toBeNull();
            expect(f.view.queryByTestId("calendar-delete-dialog")).toBeNull();
            expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
        } finally {
            f.dispose();
        }
    });

    it("allows a pending move to finish when Today keeps the same period", async () => {
        const f = await fixture();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const originalMaterialize = f.provider.materialize;
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            const start = f.old.start!;
            f.provider.materialize = async () => {
                f.provider.materialize = originalMaterialize;
                entered.resolve();
                await release.promise;
                return originalMaterialize.call(f.provider);
            };
            await submit(f, "move", f.old.key);
            await entered.promise;
            expect(f.old.start).toBe(start);

            await fireEvent.click(f.view.getByTestId("calendar-nav-today"));
            expect(f.refresh).toBeEnabled();
            release.resolve();
            await waitFor(() => expect(f.old.start).toBe(new Date(Date.parse(start) + 15 * 60000).toISOString()));
        } finally {
            release.resolve();
            f.provider.materialize = originalMaterialize;
            f.dispose();
        }
    });

    it("keeps an applied move when a new period loads before its writer settles", async () => {
        const f = await fixture();
        const applied = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const originalWrite = f.provider.applyWrite;
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            const movedStart = new Date(Date.parse(f.old.start!) + 15 * 60000).toISOString();
            f.provider.applyWrite = async operation => {
                const result = await originalWrite.call(f.provider, operation);
                applied.resolve();
                await release.promise;
                return result;
            };
            await submit(f, "move", f.old.key);
            await applied.promise;
            expect(f.old.start).toBe(movedStart);
            const afterWrite = Y.encodeStateAsUpdate(f.doc);

            await fireEvent.click(f.view.getByTestId("calendar-nav-next"));
            await waitFor(() => expect(f.refresh).toBeEnabled());
            expect(f.view.queryByTestId(`calendar-entry-outline_items:${f.old.key}`)).toBeNull();
            release.resolve();
            await fireEvent.click(f.view.getByTestId("calendar-nav-prev"));
            await waitFor(() => expect(f.refresh).toBeEnabled());
            expect(f.entry(f.old.key)).toBeVisible();
            expect(f.old.start).toBe(movedStart);
            expect(Y.encodeStateAsUpdate(f.doc)).toEqual(afterWrite);
        } finally {
            release.resolve();
            f.provider.applyWrite = originalWrite;
            f.dispose();
        }
    });

    it("refuses a drag started before a refresh even when that row is still writable", async () => {
        const f = await fixture();
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            const before = Y.encodeStateAsUpdate(f.doc);
            const handle = (id: string) => f.view.getByTestId(`calendar-entry-lane-handle-outline_items:${id}`);
            const target = f.view.getByTestId("calendar-lane-header-urgent");
            await fireEvent.dragStart(handle(f.old.key));
            await fireEvent.dragOver(target);
            expect(within(target).getByText("move here")).toBeInTheDocument();

            await fireEvent.click(f.refresh);
            await waitFor(() => expect(f.refresh).toBeEnabled());
            expect(handle(f.old.key)).toBeInTheDocument();
            await fireEvent.dragOver(target);
            const staleHint = within(target).queryByText("move here");
            await fireEvent.drop(target);
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(Y.encodeStateAsUpdate(f.doc)).toEqual(before);
            expect(staleHint).toBeNull();

            await submit(f, "replace lane", f.current.key);
            await waitFor(() => expect(f.current.tags).toEqual(["urgent"]));
            expect(f.old.tags).toEqual(["work"]);
        } finally {
            f.dispose();
        }
    });

    it.each(["SQL replacement", "unmount"])("skips a queued refresh after %s", async invalidation => {
        const f = await fixture();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const query = vi.spyOn(await getPglite(), "query");
        const oldStarts = () => query.mock.calls.filter(([sql]) => sql === savedQuery).length;
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            expect(oldStarts()).toBeGreaterThan(0);
            const before = oldStarts();
            const blocker = enqueueWrite(async () => {
                entered.resolve();
                await release.promise;
            });
            await entered.promise;
            await fireEvent.click(f.refresh);
            expect(f.refresh).toBeDisabled();
            expect(oldStarts()).toBe(before);

            if (invalidation === "unmount") f.view.unmount();
            else f.replaceQuery();

            release.resolve();
            await blocker;
            await enqueueWrite(async () => {});
            if (invalidation === "SQL replacement") {
                await waitFor(() => expect(f.refresh).toBeEnabled());
                expect(f.entry(f.old.key)).toHaveTextContent("Replacement");
            }
            expect(oldStarts()).toBe(before);
        } finally {
            release.resolve();
            query.mockRestore();
            f.dispose();
        }
    });

    it("does not schedule another SELECT when an applied lane write settles after unmount", async () => {
        const f = await fixture();
        const applied = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const originalWrite = f.provider.applyWrite;
        const query = vi.spyOn(await getPglite(), "query");
        const timeout = vi.spyOn(globalThis, "setTimeout");
        try {
            await waitFor(() => expect(f.refresh).toBeEnabled(), { timeout: 15000 });
            f.provider.applyWrite = async operation => {
                const result = await originalWrite.call(f.provider, operation);
                applied.resolve();
                await release.promise;
                return result;
            };
            await submit(f, "replace lane", f.old.key);
            await applied.promise;
            expect(f.old.tags).toEqual(["urgent"]);
            f.view.unmount();
            query.mockClear();
            timeout.mockClear();

            release.resolve();
            await new Promise(resolve => setTimeout(resolve, REQUERY_DEBOUNCE_MS + 50));
            await enqueueWrite(async () => {});
            expect(timeout.mock.calls.filter(([, delay]) => delay === REQUERY_DEBOUNCE_MS)).toEqual([]);
            expect(query.mock.calls.filter(([sql]) => sql === savedQuery)).toEqual([]);
        } finally {
            release.resolve();
            query.mockRestore();
            timeout.mockRestore();
            f.provider.applyWrite = originalWrite;
            f.dispose();
        }
    });
});
