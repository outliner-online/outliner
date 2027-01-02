// Yjs data model for the calendar feature.
//
// A calendar has a query and view settings and no data of its own, so unlike
// a table it needs no subdoc: a flat `calendars` Y.Map on the project doc
// (id -> Y.Map of settings) holds it, in the same shape `schedules` already
// uses (see scheduleRuleService.ts). See docs/crdt-sql-architecture.md §6.6.

import type { Project } from "$shared/app-schema";
import {
    EXPLICIT_SELECT_ALIAS_POLICY_VERSION,
    validateExplicitSelectAliases,
} from "$shared/services/explicitSelectAlias";
import type { CalendarValueType } from "$shared/types/yjs-types";
import { v4 as uuid } from "uuid";
import * as Y from "yjs";
import { findCalendarPlacements } from "../objectManager/objectPlacements";
import { canReplayProjectHistory } from "../undo/projectHistoryAuthorization";
import { globalUndoRouter } from "../undo/undoRouter.svelte";
import { isValidIanaTimeZone } from "./calendarTimezone";

export const DEFAULT_CALENDAR_VIEW_TYPE = "week";

/** The four fixed roles a calendar assigns over its query's result columns. */
export type CalendarRoleKey = "roleTitle" | "roleStart" | "roleAllDay" | "roleDuration";

/** Wall-clock minutes-from-midnight default for the grid's working-hours band: 09:00. */
export { DEFAULT_WORKING_HOURS_START_MINUTES } from "$shared/services/calendarHourMinuteLayout";
/** Wall-clock minutes-from-midnight default for the grid's working-hours band: 18:00. */
export { DEFAULT_WORKING_HOURS_END_MINUTES } from "$shared/services/calendarHourMinuteLayout";

export interface CalendarSettings {
    name: string;
    query: string;
    viewType: string;
    timezone?: string;
    roleTitle?: string;
    roleStart?: string;
    roleAllDay?: string;
    roleDuration?: string;
    /** Deadline role (#4341's `due`): rendered as a marker, never a block (§6.1/§4347). */
    roleDue?: string;
    /** Zero or more result columns to group entries by. */
    groupAxes: string[];
    /**
     * Preferred lane order for the top-level grouping axis, most-preferred
     * value first (docs/crdt-sql-architecture.md §6.3). Configured through a
     * dropdown on the calendar rather than inferred, so it is undoable and
     * shared with the calendar like any other view setting.
     */
    laneOrder: string[];
    /** Whether a lane with no current entries is still rendered (default false). */
    showEmptyLanes?: boolean;
    /** 0 (Sunday) .. 6 (Saturday). Undefined means "use the locale's default". */
    weekStart?: number;
    /** Minutes from midnight where the time-grid's initial scroll lands. */
    workingHoursStartMinutes?: number;
    /** Minutes from midnight where the working-hours band ends. */
    workingHoursEndMinutes?: number;
    /** Gantt's own axis granularity (#4350): day / week / month / quarter. Undefined means "day". */
    ganttScale?: string;
}

export interface CalendarListEntry {
    id: string;
    settings: CalendarSettings;
}

const calendarUndoManagers = new WeakMap<Y.Doc, { undo: Y.UndoManager; ownerEnded: () => void; }>();

/**
 * Ensure a `Y.UndoManager` scoped to the `calendars` map exists and is
 * registered with the global router, so every create/update/delete below is
 * undoable (docs/crdt-sql-architecture.md §4.6). The Project document owns
 * this scope across all Calendar placements.
 */
export function ensureCalendarUndoManager(project: Project): Y.UndoManager {
    const doc = project.ydoc;
    const existing = calendarUndoManagers.get(doc);
    if (existing) return existing.undo;

    const undo = new Y.UndoManager(project.calendars, { trackedOrigins: new Set([null]) });
    const ownerEnded = () => destroyCalendarUndoManager(doc);
    calendarUndoManagers.set(doc, { undo, ownerEnded });
    doc.on("destroy", ownerEnded);
    globalUndoRouter.register(undo, { authorize: () => canReplayProjectHistory(doc) });
    return undo;
}

/** End the Project's Calendar history scope during document teardown. */
export function destroyCalendarUndoManager(doc: Y.Doc): void {
    const managed = calendarUndoManagers.get(doc);
    if (!managed) return;
    doc.off("destroy", managed.ownerEnded);
    globalUndoRouter.unregister(managed.undo);
    managed.undo.destroy();
    calendarUndoManagers.delete(doc);
}

/** The registry map in the project doc: calendarId -> Y.Map of settings. */
export function getCalendarMap(project: Project, calendarId: string): Y.Map<CalendarValueType> | undefined {
    return project.calendars.get(calendarId);
}

function readCalendarSettings(calendarMap: Y.Map<CalendarValueType>): CalendarSettings {
    const groupAxesValue = calendarMap.get("groupAxes");
    const laneOrderValue = calendarMap.get("laneOrder");

    // De-duplicate in read path for backward compatibility with older documents
    // that may have stored duplicates in Y.Array due to concurrent edits.
    const readArray = (value: unknown) => {
        if (Array.isArray(value)) return Array.from(new Set(value));
        if (value instanceof Y.Array) return Array.from(new Set(value.toArray()));
        return [];
    };

    return {
        name: String(calendarMap.get("name") ?? ""),
        query: String(calendarMap.get("query") ?? ""),
        viewType: String(calendarMap.get("viewType") ?? DEFAULT_CALENDAR_VIEW_TYPE),
        timezone: calendarMap.get("timezone") as string | undefined,
        roleTitle: calendarMap.get("roleTitle") as string | undefined,
        roleStart: calendarMap.get("roleStart") as string | undefined,
        roleAllDay: calendarMap.get("roleAllDay") as string | undefined,
        roleDuration: calendarMap.get("roleDuration") as string | undefined,
        roleDue: calendarMap.get("roleDue") as string | undefined,
        groupAxes: readArray(groupAxesValue),
        laneOrder: readArray(laneOrderValue),
        showEmptyLanes: calendarMap.get("showEmptyLanes") as boolean | undefined,
        weekStart: calendarMap.get("weekStart") as number | undefined,
        workingHoursStartMinutes: calendarMap.get("workingHoursStartMinutes") as number | undefined,
        workingHoursEndMinutes: calendarMap.get("workingHoursEndMinutes") as number | undefined,
        ganttScale: calendarMap.get("ganttScale") as string | undefined,
    };
}

export function getCalendar(project: Project, calendarId: string): CalendarSettings | undefined {
    const calendarMap = getCalendarMap(project, calendarId);
    return calendarMap ? readCalendarSettings(calendarMap) : undefined;
}

/** Whether this persisted Calendar query is governed by the explicit-alias policy. */
export function calendarRequiresExplicitAliases(project: Project, calendarId: string): boolean {
    return getCalendarMap(project, calendarId)?.get("sqlAliasPolicyVersion") === EXPLICIT_SELECT_ALIAS_POLICY_VERSION;
}

export function listCalendars(project: Project): CalendarListEntry[] {
    const entries: CalendarListEntry[] = [];
    project.calendars.forEach((calendarMap, id) => {
        entries.push({ id, settings: readCalendarSettings(calendarMap) });
    });
    return entries;
}

/**
 * Create a new calendar. Returns the new calendar id.
 */
export function createCalendar(
    project: Project,
    options: Partial<CalendarSettings> & { name: string; calendarId?: string; },
): string {
    ensureCalendarUndoManager(project);
    const calendarId = options.calendarId ?? uuid();
    const calendarMap = new Y.Map<CalendarValueType>();
    if (options.query?.trim()) validateExplicitSelectAliases(options.query);

    calendarMap.set("name", options.name);
    calendarMap.set("query", options.query ?? "");
    if (options.query?.trim()) calendarMap.set("sqlAliasPolicyVersion", EXPLICIT_SELECT_ALIAS_POLICY_VERSION);
    calendarMap.set("viewType", options.viewType ?? DEFAULT_CALENDAR_VIEW_TYPE);
    if (options.timezone) calendarMap.set("timezone", assertValidTimezone(options.timezone));
    if (options.roleTitle) calendarMap.set("roleTitle", options.roleTitle);
    if (options.roleStart) calendarMap.set("roleStart", options.roleStart);
    if (options.roleAllDay) calendarMap.set("roleAllDay", options.roleAllDay);
    if (options.roleDuration) calendarMap.set("roleDuration", options.roleDuration);
    if (options.roleDue) calendarMap.set("roleDue", options.roleDue);
    if (options.weekStart !== undefined) calendarMap.set("weekStart", options.weekStart);
    if (options.workingHoursStartMinutes !== undefined) {
        calendarMap.set("workingHoursStartMinutes", options.workingHoursStartMinutes);
    }
    if (options.workingHoursEndMinutes !== undefined) {
        calendarMap.set("workingHoursEndMinutes", options.workingHoursEndMinutes);
    }
    if (options.ganttScale) calendarMap.set("ganttScale", options.ganttScale);
    if (options.showEmptyLanes !== undefined) calendarMap.set("showEmptyLanes", options.showEmptyLanes);

    if (options.groupAxes && options.groupAxes.length > 0) {
        calendarMap.set("groupAxes", options.groupAxes);
    }
    if (options.laneOrder && options.laneOrder.length > 0) {
        calendarMap.set("laneOrder", options.laneOrder);
    }

    project.calendars.set(calendarId, calendarMap);
    return calendarId;
}

function setOrClear(calendarMap: Y.Map<CalendarValueType>, key: string, value: string | undefined): void {
    if (value === undefined || value === "") calendarMap.delete(key);
    else calendarMap.set(key, value);
}

function setOrClearNumber(calendarMap: Y.Map<CalendarValueType>, key: string, value: number | undefined): void {
    if (value === undefined) calendarMap.delete(key);
    else calendarMap.set(key, value);
}

function setOrClearBoolean(calendarMap: Y.Map<CalendarValueType>, key: string, value: boolean | undefined): void {
    if (value === undefined) calendarMap.delete(key);
    else calendarMap.set(key, value);
}

/**
 * Reject an unrecognized IANA zone at edit time (§6.5's acceptance criteria),
 * rather than storing a value that only fails later, inside a query's
 * `SET LOCAL`. An absent/empty timezone is not validated here — it means
 * "viewer-local" and is handled by `setOrClear`/`resolveCalendarTimezone`.
 */
function assertValidTimezone(timezone: string): string {
    if (!isValidIanaTimeZone(timezone)) throw new Error(`Invalid timezone: ${timezone}`);
    return timezone;
}

/**
 * Update settings of an existing calendar. Only the provided keys are
 * touched — an update never prunes a role/group-axis assignment that simply
 * was not part of this call (the candidate list a query returns may change
 * independently; see the role editor).
 */
export function updateCalendar(
    project: Project,
    calendarId: string,
    updates: Partial<CalendarSettings>,
): void {
    ensureCalendarUndoManager(project);
    const calendarMap = getCalendarMap(project, calendarId);
    if (!calendarMap) throw new Error(`Calendar with id ${calendarId} not found`);
    const queryChanged = updates.query !== undefined && updates.query !== String(calendarMap.get("query") ?? "");
    if (queryChanged) validateExplicitSelectAliases(updates.query!);

    project.ydoc.transact(() => {
        if (updates.name !== undefined) calendarMap.set("name", updates.name);
        if (queryChanged) {
            calendarMap.set("query", updates.query!);
            calendarMap.set("sqlAliasPolicyVersion", EXPLICIT_SELECT_ALIAS_POLICY_VERSION);
        }
        if (updates.viewType !== undefined) calendarMap.set("viewType", updates.viewType);
        if (updates.timezone !== undefined) {
            setOrClear(calendarMap, "timezone", updates.timezone === "" ? "" : assertValidTimezone(updates.timezone));
        }
        if (updates.roleTitle !== undefined) setOrClear(calendarMap, "roleTitle", updates.roleTitle);
        if (updates.roleStart !== undefined) setOrClear(calendarMap, "roleStart", updates.roleStart);
        if (updates.roleAllDay !== undefined) setOrClear(calendarMap, "roleAllDay", updates.roleAllDay);
        if (updates.roleDuration !== undefined) setOrClear(calendarMap, "roleDuration", updates.roleDuration);
        if (updates.roleDue !== undefined) setOrClear(calendarMap, "roleDue", updates.roleDue);
        if (updates.weekStart !== undefined) setOrClearNumber(calendarMap, "weekStart", updates.weekStart);
        if (updates.workingHoursStartMinutes !== undefined) {
            setOrClearNumber(calendarMap, "workingHoursStartMinutes", updates.workingHoursStartMinutes);
        }
        if (updates.workingHoursEndMinutes !== undefined) {
            setOrClearNumber(calendarMap, "workingHoursEndMinutes", updates.workingHoursEndMinutes);
        }
        if (updates.ganttScale !== undefined) setOrClear(calendarMap, "ganttScale", updates.ganttScale);
        if (updates.groupAxes !== undefined) {
            if (updates.groupAxes.length === 0) calendarMap.delete("groupAxes");
            else calendarMap.set("groupAxes", updates.groupAxes);
        }
        if (updates.laneOrder !== undefined) {
            if (updates.laneOrder.length === 0) calendarMap.delete("laneOrder");
            else calendarMap.set("laneOrder", updates.laneOrder);
        }
        if (updates.showEmptyLanes !== undefined) {
            setOrClearBoolean(calendarMap, "showEmptyLanes", updates.showEmptyLanes);
        }
    });
}

export function renameCalendar(project: Project, calendarId: string, name: string): void {
    ensureCalendarUndoManager(project);
    const calendarMap = getCalendarMap(project, calendarId);
    if (calendarMap) calendarMap.set("name", name);
}

export function deleteCalendar(project: Project, calendarId: string): void {
    ensureCalendarUndoManager(project);
    project.calendars.delete(calendarId);
}

/**
 * Delete a Calendar and clear every outline item that directly renders it, as
 * one undoable user operation (issue #5119's Object Manager Delete).
 *
 * `project.calendars` already has its own always-registered `Y.UndoManager`
 * (see `ensureCalendarUndoManager`), so a plain `deleteCalendar` inside the
 * same transaction as clearing outline placements would push two separate
 * router entries for one user action — one from that manager, one from the
 * outline tree's. A manual entry replaces both with exactly one.
 */
export function removeCalendarWithPlacements(project: Project, calendarId: string): boolean {
    const calendarMap = getCalendarMap(project, calendarId);
    if (!calendarMap) return false;

    const settings = readCalendarSettings(calendarMap);
    const placements = findCalendarPlacements(project, calendarId);
    const doc = project.ydoc;

    // Registered up front, not inside `applyDelete`: `captureManual` snapshots
    // which managers are registered *before* running the transact so it can
    // purge whatever they auto-capture, and a manager created only partway
    // through that run would miss the snapshot entirely.
    ensureCalendarUndoManager(project);

    const applyDelete = () => {
        doc.transact(() => {
            for (const placement of placements) {
                try {
                    const nodeValue = project.tree.getNodeValueFromKey(placement.itemKey) as
                        | Y.Map<unknown>
                        | undefined;
                    if (nodeValue) {
                        nodeValue.set("componentType", undefined);
                        nodeValue.set("calendarId", undefined);
                    }
                } catch (_e) {
                    // Item deleted concurrently; nothing to clear.
                }
            }
            project.calendars.delete(calendarId);
        });
    };

    const applyRestore = () => {
        doc.transact(() => {
            createCalendar(project, { ...settings, calendarId });
            for (const placement of placements) {
                try {
                    const nodeValue = project.tree.getNodeValueFromKey(placement.itemKey) as
                        | Y.Map<unknown>
                        | undefined;
                    if (nodeValue) {
                        nodeValue.set("componentType", "calendar");
                        nodeValue.set("calendarId", calendarId);
                    }
                } catch (_e) {
                    // Item deleted since the Calendar was removed; nothing to restore onto.
                }
            }
        });
    };

    globalUndoRouter.captureManual(applyDelete, {
        type: "manual",
        label: `Delete Calendar "${settings.name}"`,
        undo: applyRestore,
        redo: applyDelete,
    });

    return true;
}

/**
 * Subscribe to changes on the calendars registry: any calendar created,
 * edited or deleted. Mirrors the observeDeep mirror pattern (AGENTS.md §11)
 * rather than polling. Returns an unsubscribe function.
 */
export function observeCalendars(project: Project, onChange: () => void): () => void {
    const handler = () => onChange();
    project.calendars.observeDeep(handler);
    return () => project.calendars.unobserveDeep(handler);
}
