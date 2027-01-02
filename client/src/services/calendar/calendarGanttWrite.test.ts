import { Project } from "$shared/app-schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildCalendarEntries, type CalendarEntry } from "./calendarEntries";
import { layoutGantt } from "./calendarGanttLayout";
import { analyzeGanttSubtreeShift, applyGanttSubtreeShift } from "./calendarGanttWrite";

const DAY = 86_400_000;
const T0 = Date.parse("2026-03-01T00:00:00Z");

describe("analyzeGanttSubtreeShift", () => {
    const WRITABLE_COLUMNS = new Map([["start", "start_at"]]);
    const ROLES = { roleStart: "start" };

    it("collects the root plus every start-bearing descendant, skipping structural/due-only members", () => {
        const parentEntry: CalendarEntry = {
            key: "p",
            sourceKind: "outline_items",
            sourceId: "p",
            title: "Parent",
            raw: {},
        };
        const childEntry: CalendarEntry = {
            key: "c",
            sourceKind: "outline_items",
            sourceId: "c",
            parentId: "p",
            title: "Child",
            startMs: T0,
            allDay: false,
            raw: {},
        };
        const dueOnlyEntry: CalendarEntry = {
            key: "d",
            sourceKind: "outline_items",
            sourceId: "d",
            parentId: "p",
            title: "Deadline",
            dueMs: T0 + 5 * DAY,
            raw: {},
        };
        const entryByKey = new Map([[parentEntry.key, parentEntry], [childEntry.key, childEntry], [dueOnlyEntry.key,
            dueOnlyEntry]]);
        const { rows } = layoutGantt([parentEntry, childEntry, dueOnlyEntry], []);
        const parentRow = rows!.find((r) => r.key === "p")!;

        const analysis = analyzeGanttSubtreeShift(parentRow, entryByKey, ROLES, WRITABLE_COLUMNS);
        expect(analysis.shiftable).toBe(true);
        expect(analysis.members).toEqual([{ key: "c", itemId: "c", allDay: false, startMs: T0 }]);
    });

    it.each([
        ["unaddressable", {}],
        ["a table row", { sourceKind: "tasks", sourceId: "c" }],
    ])("is not shiftable when a start-bearing descendant is %s", (_name, source) => {
        const parentEntry: CalendarEntry = {
            key: "p",
            sourceKind: "outline_items",
            sourceId: "p",
            title: "Parent",
            raw: {},
        };
        const unaddressableChild: CalendarEntry = {
            key: "c",
            parentId: "p",
            title: "Child",
            startMs: T0,
            allDay: false,
            raw: {},
            ...source,
        };
        const entryByKey = new Map([[parentEntry.key, parentEntry], [unaddressableChild.key, unaddressableChild]]);
        const { rows } = layoutGantt([parentEntry, unaddressableChild], []);
        const parentRow = rows!.find((r) => r.key === "p")!;

        const analysis = analyzeGanttSubtreeShift(parentRow, entryByKey, ROLES, WRITABLE_COLUMNS);
        expect(analysis.shiftable).toBe(false);
    });

    it("is not shiftable when the role resolves to a calculated (non-writable) column", () => {
        const parentEntry: CalendarEntry = {
            key: "p",
            sourceKind: "outline_items",
            sourceId: "p",
            title: "Parent",
            raw: {},
        };
        const childEntry: CalendarEntry = {
            key: "c",
            sourceKind: "outline_items",
            sourceId: "c",
            parentId: "p",
            title: "Child",
            startMs: T0,
            allDay: false,
            raw: {},
        };
        const entryByKey = new Map([[parentEntry.key, parentEntry], [childEntry.key, childEntry]]);
        const { rows } = layoutGantt([parentEntry, childEntry], []);
        const parentRow = rows!.find((r) => r.key === "p")!;

        const analysis = analyzeGanttSubtreeShift(parentRow, entryByKey, { roleStart: "bucket" }, WRITABLE_COLUMNS);
        expect(analysis.shiftable).toBe(false);
    });

    it.each([
        ["start_at", false],
        ["start_on", true],
    ] as const)("includes the root's own %s when it carries one, alongside descendants", (column, allDay) => {
        const parentEntry: CalendarEntry = {
            key: "p",
            sourceKind: "outline_items",
            sourceId: "p",
            title: "Parent",
            startMs: T0 - DAY,
            allDay,
            raw: {},
        };
        const childEntry: CalendarEntry = {
            key: "c",
            sourceKind: "outline_items",
            sourceId: "c",
            parentId: "p",
            title: "Child",
            startMs: T0,
            allDay,
            raw: {},
        };
        const entryByKey = new Map([[parentEntry.key, parentEntry], [childEntry.key, childEntry]]);
        const { rows } = layoutGantt([parentEntry, childEntry], []);
        const parentRow = rows!.find((r) => r.key === "p")!;

        const analysis = analyzeGanttSubtreeShift(parentRow, entryByKey, ROLES, new Map([["start", column]]));
        expect(analysis.shiftable).toBe(true);
        expect(analysis.members).toContainEqual({ key: "p", itemId: "p", allDay, startMs: T0 - DAY });
        expect(analysis.members).toContainEqual({ key: "c", itemId: "c", allDay, startMs: T0 });
    });
});

describe("applyGanttSubtreeShift — real Yjs project, one undo entry per drag", () => {
    it("writes the outline items addressed by a projected roll-up and its child", () => {
        const project = Project.createInstance("Test");
        const parent = project.items.addNode("tester");
        const child = parent.items.addNode("tester");
        parent.start = new Date(T0).toISOString();
        child.start = new Date(T0 + DAY).toISOString();
        const roles = { roleStart: "start_at", roleDuration: "duration" };
        const rows = [parent, child].map(item => ({
            source_kind: "outline_items",
            source_id: item.key,
            parent_id: item === child ? parent.key : undefined,
            start_at: item.start,
            duration: "P1D",
        }));
        const entries = buildCalendarEntries({ columns: Object.keys(rows[0]), rows }, roles, "UTC");
        const parentRow = layoutGantt(entries, []).rows!.find(row => row.key === `outline_items:${parent.key}`)!;
        expect(parentRow.isRollup).toBe(true);
        const analysis = analyzeGanttSubtreeShift(
            parentRow,
            new Map(entries.map(entry => [entry.key, entry])),
            roles,
            new Map([["start_at", "start_at"]]),
        );
        expect(analysis.shiftable).toBe(true);
        expect(analysis.members.map(member => member.key)).toEqual([
            `outline_items:${parent.key}`,
            `outline_items:${child.key}`,
        ]);

        applyGanttSubtreeShift(project, analysis.members, DAY, "UTC");

        expect(parent.start).toBe(new Date(T0 + DAY).toISOString());
        expect(child.start).toBe(new Date(T0 + 2 * DAY).toISOString());
    });

    it("shifts every member's start by the delta, preserving relative offsets", () => {
        const project = Project.createInstance("Test");
        const child1 = project.items.addNode("tester");
        const child2 = project.items.addNode("tester");
        child1.allDay = false;
        child1.start = new Date(T0).toISOString();
        child2.allDay = true;
        child2.start = "2026-03-05";

        applyGanttSubtreeShift(
            project,
            [
                { key: child1.key, itemId: child1.key, allDay: false, startMs: T0 },
                { key: child2.key, itemId: child2.key, allDay: true, startMs: Date.parse("2026-03-05T00:00:00Z") },
            ],
            2 * DAY,
            "UTC",
        );

        expect(child1.start).toBe(new Date(T0 + 2 * DAY).toISOString());
        expect(child2.start).toBe("2026-03-07");
    });

    // Same inverse as `writeCalendarEntryStart`: an all-day member's shifted
    // date is named in the calendar's zone, so a two-day drag moves it exactly
    // two days regardless of the viewer's offset from UTC.
    it("names a shifted all-day date in the calendar's zone", () => {
        const project = Project.createInstance("Test");
        const child = project.items.addNode("tester");
        child.allDay = true;
        child.start = "2026-03-05";

        applyGanttSubtreeShift(
            project,
            [
                // Midnight of 2026-03-05 in Asia/Tokyo.
                { key: child.key, itemId: child.key, allDay: true, startMs: Date.parse("2026-03-04T15:00:00Z") },
            ],
            2 * DAY,
            "Asia/Tokyo",
        );

        expect(child.start).toBe("2026-03-07");
    });

    it("is a no-op for an empty member list or a zero delta", () => {
        const project = Project.createInstance("Test");
        const item = project.items.addNode("tester");
        item.start = new Date(T0).toISOString();

        applyGanttSubtreeShift(project, [], 5 * DAY, "UTC");
        expect(item.start).toBe(new Date(T0).toISOString());

        applyGanttSubtreeShift(project, [{ key: item.key, itemId: item.key, allDay: false, startMs: T0 }], 0, "UTC");
        expect(item.start).toBe(new Date(T0).toISOString());
    });

    it("skips a member whose item was concurrently deleted rather than throwing", () => {
        const project = Project.createInstance("Test");
        const survivor = project.items.addNode("tester");
        survivor.start = new Date(T0).toISOString();
        const deletedKey = "not-a-real-key";

        expect(() =>
            applyGanttSubtreeShift(
                project,
                [
                    { key: deletedKey, itemId: deletedKey, allDay: false, startMs: T0 },
                    { key: survivor.key, itemId: survivor.key, allDay: false, startMs: T0 },
                ],
                DAY,
                "UTC",
            )
        ).not.toThrow();
        expect(survivor.start).toBe(new Date(T0 + DAY).toISOString());
    });

    it("lands every member's write in a single Y.UndoManager stack item", () => {
        const project = Project.createInstance("Test");
        const child1 = project.items.addNode("tester");
        const child2 = project.items.addNode("tester");
        child1.allDay = false;
        child1.start = new Date(T0).toISOString();
        child2.allDay = false;
        child2.start = new Date(T0 + DAY).toISOString();

        // Mirrors store.svelte.ts's outline undo manager: default (null) origin only.
        const undoManager = new Y.UndoManager(project.ydoc.getMap("orderedTree"), { trackedOrigins: new Set([null]) });
        try {
            applyGanttSubtreeShift(
                project,
                [
                    { key: child1.key, itemId: child1.key, allDay: false, startMs: T0 },
                    { key: child2.key, itemId: child2.key, allDay: false, startMs: T0 + DAY },
                ],
                3 * DAY,
                "UTC",
            );

            expect(undoManager.undoStack.length).toBe(1);

            undoManager.undo();
            expect(child1.start).toBe(new Date(T0).toISOString());
            expect(child2.start).toBe(new Date(T0 + DAY).toISOString());
        } finally {
            undoManager.destroy();
        }
    });
});
