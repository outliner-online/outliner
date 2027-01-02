<script lang="ts">
// Orchestrates one calendar: owns the query-execution session, keeps a plain
// $state mirror of the calendar's Y.Map (AGENTS.md §11 mirror pattern), hosts
// the role-assignment editor, and renders the day/multi-day/week/month grid
// views over the query result (#4347; Gantt is #4350, still a later piece).
//
// CalendarPlacement keys the session by its registry entry, including same-ID replacements.

import SelectRefreshControls from "../yjstable/SelectRefreshControls.svelte";
import { intervalOnly, SelectRefresh } from "../../services/yjstable/selectRefresh.svelte";
import { onDestroy, onMount, untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import type { Project } from "$shared/app-schema";
import type { CalendarObservationContextV1, CalendarProjectionResult } from "$shared/notifications/calendarProjection";
import type { CalendarHoursVisibleModel } from "$shared/notifications/calendarHoursVisibleModel";
import * as Y from "yjs";
import { analyzeCalendarEditability } from "../../services/calendar/calendarEditability";
import { analyzeCalendarColumnWritability } from "../../services/calendar/calendarColumnWritability";
import { buildCalendarEntries, type CalendarEntry } from "../../services/calendar/calendarEntries";
import type { CalendarDayVisibleModel } from "$shared/notifications/calendarDayVisibleModel";
import { deriveCalendarVisibleModel } from "$shared/notifications/calendarVisibleModel";
import { CALENDAR_DAYS_MODE_LABELS, type CalendarDaysVisibleModel } from "$shared/notifications/calendarDaysVisibleModel";
import type { CalendarGanttVisibleModel } from "$shared/notifications/calendarGanttVisibleModel";
import { GANTT_MODE_LABEL } from "$shared/services/calendarGanttPresentation";
import type { CalendarMonthVisibleModel } from "$shared/notifications/calendarMonthVisibleModel";
import {
    resolveCalendarEntryWritability,
    writeCalendarEntryDuration,
    writeCalendarEntryStart,
} from "../../services/calendar/calendarEntryWrite";
import type { GanttRow } from "../../services/calendar/calendarGanttLayout";
import { analyzeGanttSubtreeShift, applyGanttSubtreeShift, type GanttSubtreeShiftAnalysis } from "../../services/calendar/calendarGanttWrite";
import {
    computeGanttRange,
    computeGanttTicks,
    computeViewRange,
    DEFAULT_GANTT_SCALE,
    type GanttScale,
    shiftAnchor,
    shiftGanttAnchor,
    todayAnchor,
    type CalendarViewType,
} from "../../services/calendar/calendarGridRange";
import { computeDayHeaders, formatCalendarRangeLabel } from "../../services/calendar/calendarDayHeaders";
import { HOUR_MAP_MODE_LABEL, layoutHourMinuteGrid } from "../../services/calendar/calendarHourMinuteLayout";
import {
    collapseLanePath,
    entryAxisValues,
    groupCalendarEntries,
    isMultiValuedAxis,
} from "../../services/calendar/calendarGrouping";
import { isLaneDropWritable, writeCalendarLaneDrop } from "../../services/calendar/calendarLaneWrite";
import { resolveDefaultWeekStart } from "../../services/calendar/calendarLocale";
import { layoutMonthGrid, MONTH_MODE_LABEL } from "../../services/calendar/calendarMonthGridLayout";
import { isOutlineItemAddressable, navigateToOutlineItem } from "../../services/navigation/outlineItemNavigation";
import {
    applyOptimisticOverrides,
    clearOptimisticOverrideFields,
    createOptimisticOverrides,
    reconcileOptimisticOverrides,
    setOptimisticOverride,
    type OptimisticOverrides,
} from "../../services/calendar/calendarOptimisticPlacement";
import { runCalendarQuery } from "../../services/calendar/calendarQueryRunner";
import {
    DEFAULT_WORKING_HOURS_END_MINUTES,
    DEFAULT_WORKING_HOURS_START_MINUTES,
    type CalendarSettings,
    DEFAULT_CALENDAR_VIEW_TYPE,
    calendarRequiresExplicitAliases,
    ensureCalendarUndoManager,
    getCalendarMap,
    updateCalendar,
} from "../../services/calendar/calendarService";
import { layoutTimeGrid } from "../../services/calendar/calendarTimeGridLayout";
import { listSupportedTimeZones, resolveCalendarTimezone } from "../../services/calendar/calendarTimezone";
import { globalUndoRouter } from "../../services/undo/undoRouter.svelte";
import { shouldYieldToNativeContextMenu } from "../../lib/nativeContextMenu";
import { ITEMS_RELATION_NAME } from "../../services/yjstable/itemsRelation";
import { projectSchemaName } from "../../services/yjstable/sqlNames";
import { createTableEngineSession } from "../../services/yjstable/tableEngine";
import { REQUERY_DEBOUNCE_MS, type TableQueryResult } from "../../services/yjstable/tableSyncAdapter";
import CalendarGanttChart from "./CalendarGanttChart.svelte";
import CalendarCreateEntryDialog from "./CalendarCreateEntryDialog.svelte";
import CalendarDeleteEntryDialog from "./CalendarDeleteEntryDialog.svelte";
import CalendarEntryContextMenu from "./CalendarEntryContextMenu.svelte";
import CalendarHourMinuteGrid from "./CalendarHourMinuteGrid.svelte";
import CalendarLaneTimeGrid from "./CalendarLaneTimeGrid.svelte";
import CalendarMonthGrid from "./CalendarMonthGrid.svelte";
import CalendarRoleEditor from "./CalendarRoleEditor.svelte";
import CalendarTimeGrid from "./CalendarTimeGrid.svelte";

interface Props {
    isReadOnly?: boolean;
    project: Project;
    projectId?: string;
    calendarId: string;
    observationContext?: CalendarObservationContextV1;
    onVisibleProjection?: (result: CalendarProjectionResult) => void;
}

let { isReadOnly = false, project, projectId, calendarId, observationContext, onVisibleProjection }: Props = $props();

const refreshPolicy = new SelectRefresh();
// svelte-ignore state_referenced_locally
const mountedEntry = getCalendarMap(project, calendarId);
const EMPTY_SETTINGS: CalendarSettings = {
    name: "",
    query: "",
    viewType: DEFAULT_CALENDAR_VIEW_TYPE,
    groupAxes: [],
    laneOrder: [],
};

const VIEW_TYPE_OPTIONS: { value: string; label: string; }[] = [
    { value: "day", label: "Day" },
    { value: "hours", label: HOUR_MAP_MODE_LABEL },
    { value: "days", label: CALENDAR_DAYS_MODE_LABELS.days },
    { value: "week", label: CALENDAR_DAYS_MODE_LABELS.week },
    { value: "month", label: MONTH_MODE_LABEL },
    { value: "gantt", label: GANTT_MODE_LABEL },
];

const GANTT_SCALES = new Set<GanttScale>(["day", "week", "month", "quarter"]);

function hasAcceptedProjection(type: string): type is "day" | "hours" | "days" | "week" | "month" | "gantt" {
    return type === "day" || type === "hours" || type === "days" || type === "week" || type === "month" || type === "gantt";
}

let settings = $state<CalendarSettings>(EMPTY_SETTINGS);
let queryInput = $state("");
let result = $state<TableQueryResult>({ columns: [], rows: [] });
let queryError = $state<string | undefined>(undefined);
let writeError = $state<string | undefined>(undefined);
let catalogResultCurrent = $state(false);
let awaitingViewResult = $state(false);
let acceptedDayModel = $state<CalendarDayVisibleModel | undefined>(undefined);
let acceptedHoursModel = $state<CalendarHoursVisibleModel | undefined>(undefined);
let acceptedDaysModel = $state<CalendarDaysVisibleModel | undefined>(undefined);
let acceptedGanttModel = $state<CalendarGanttVisibleModel | undefined>(undefined);
let ganttCollapsedEntryKeys = $state<string[]>([...(untrack(() => observationContext?.collapsedEntryKeys) ?? [])]);
let acceptedMonthModel = $state<CalendarMonthVisibleModel | undefined>(undefined);
let acceptedEvidence: {
    result: TableQueryResult;
    context: CalendarObservationContextV1;
} | undefined;
let anchorUtcMs = $state(untrack(() => observationContext?.anchorUtcMs) ?? Date.now());
let optimisticOverrides = $state<OptimisticOverrides>(createOptimisticOverrides());
let showCreateDialog = $state(false);
let createDefaultStartMs = $state<number | undefined>(undefined);
let deleteTarget = $state.raw<{ entry: CalendarEntry; generation: number }>();
let contextEntry = $state<CalendarEntry | undefined>(undefined);
let contextMenuX = $state(0);
let contextMenuY = $state(0);
let contextReturnFocus = $state<HTMLElement | undefined>(undefined);

let showSettings = $state(false);
let isInitialSyncDone = false;

const editability = $derived(analyzeCalendarEditability(result.columns));
const writableColumns = $derived(analyzeCalendarColumnWritability(settings.query));
// The view's timezone (§6.5) is an explicit, visible setting: absent means
// viewer-local, resolved here rather than left implicit. The SQL session
// timezone for this calendar's own query must equal it (`runQuery` below),
// and the grid range below is computed in it, so two collaborators viewing a
// calendar with a fixed timezone see the same window regardless of either
// viewer's own local zone.
const locale = $derived(observationContext?.locale);
const timeZone = $derived(observationContext?.timeZone ?? resolveCalendarTimezone(settings.timezone));
const timeZoneOptions = listSupportedTimeZones();
const weekStart = $derived(observationContext?.weekStart ?? settings.weekStart ?? resolveDefaultWeekStart());
const workingHoursStart = $derived(settings.workingHoursStartMinutes ?? DEFAULT_WORKING_HOURS_START_MINUTES);
const workingHoursEnd = $derived(settings.workingHoursEndMinutes ?? DEFAULT_WORKING_HOURS_END_MINUTES);
const KNOWN_VIEW_TYPES = new Set<CalendarViewType>(["day", "hours", "days", "week", "month"]);
const effectiveViewType = $derived(observationContext?.viewType ?? settings.viewType);
const isGantt = $derived(effectiveViewType === "gantt");
const projectsOutlineItemId = $derived(
    isGantt && analyzeCalendarColumnWritability(settings.query, ITEMS_RELATION_NAME).get("source_id") === "id",
);
// A stored viewType this component does not know how to grid (a stale
// value) falls back to "week" rather than crashing the range computation,
// which is only total over the known variants. Irrelevant when `isGantt`,
// which uses its own scale/range below.
const viewType = $derived(
    KNOWN_VIEW_TYPES.has(effectiveViewType as CalendarViewType) ? (effectiveViewType as CalendarViewType) : "week",
);
const ganttScale = $derived(
    observationContext?.ganttScale ?? (GANTT_SCALES.has(settings.ganttScale as GanttScale) ? (settings.ganttScale as GanttScale) : DEFAULT_GANTT_SCALE),
);
const range = $derived(
    isGantt ? computeGanttRange(anchorUtcMs, ganttScale, timeZone) : computeViewRange(anchorUtcMs, viewType, weekStart, timeZone),
);
const ganttTicks = $derived(isGantt ? computeGanttTicks(range.start, range.end, ganttScale, timeZone, locale) : []);
// The same visible window, in the `{ start: Date, end: Date }` shape the
// query runner injects as `view.range_start`/`view.range_end` (§6.4). The
// grid keeps working in UTC millis; only the SQL boundary needs Dates.
const queryRange = $derived({ start: new Date(range.start), end: new Date(range.end) });

const rawEntries = $derived(buildCalendarEntries(result, settings, timeZone, project, { startUtcMs: range.start, endUtcMs: range.end }));
const placedEntries = $derived(applyOptimisticOverrides(rawEntries, optimisticOverrides));
const entryByKey = $derived(new Map(placedEntries.map((e) => [e.key, e])));

// Grouping is a client-side operation over result rows, never SQL GROUP BY
// (docs/crdt-sql-architecture.md §6.3). The time-grid swimlane/lane-drop
// wiring below groups by the *first* configured axis only — a calendar's
// lane-order/show-empty-lanes settings expose one ordered list, and
// multi-level nesting inside a single swimlane stack would need its own
// per-level UI; deeper axes remain available to `groupCalendarEntries`
// directly (the Gantt view's own lane sections, #4350) but are not yet
// rendered as nested swimlanes here.
const groupAxis = $derived(settings.groupAxes[0] as string | undefined);
const groupingActive = $derived(groupAxis !== undefined);
const acceptedLaneBands = $derived(optimisticOverrides.size === 0 ? acceptedDaysModel?.bands : undefined);
const lanes = $derived(
    groupAxis
        ? acceptedLaneBands?.map(band => band.lane) ?? groupCalendarEntries(placedEntries, [groupAxis], {
            laneOrder: settings.laneOrder,
            showEmptyLanes: settings.showEmptyLanes,
        })
        : undefined,
);
const knownLaneValues = $derived(
    lanes?.map((lane) => lane.value).filter((v): v is string => v !== undefined) ?? [],
);

function laneLabelForEntry(entry: CalendarEntry): string {
    if (!groupAxis) return "";
    return collapseLanePath([entryAxisValues(entry, groupAxis)[0]]);
}

const monthLaneFilterOptions = $derived(acceptedMonthModel?.laneOptions ?? lanes?.map((lane) => collapseLanePath(lane.path)) ?? []);
let monthLaneFilter = $state<string | undefined>(untrack(() => observationContext?.monthLaneFilter) ?? undefined);
const monthFilteredEntries = $derived(
    groupingActive && monthLaneFilter !== undefined
        ? placedEntries.filter((entry) => laneLabelForEntry(entry) === monthLaneFilter)
        : placedEntries,
);

const isHourMap = $derived(!isGantt && viewType === "hours");
const acceptedTimeGridModel = $derived(viewType === "day" ? acceptedDayModel : acceptedDaysModel);
const timeGridLayout = $derived(
    isGantt || isHourMap || viewType === "month" || groupingActive
        ? undefined
        : optimisticOverrides.size === 0 && acceptedTimeGridModel
        ? acceptedTimeGridModel.layout
        : layoutTimeGrid(placedEntries, range.start, range.end),
);
// The Hour Map (#4972) is a single-day projection of the *same* entries every
// other view already has: same query, same optimistic overrides, same
// writability. Its overlap lanes are vertical sub-lanes of one day, which is a
// different thing from the grouping-axis swimlanes — so a calendar with a
// grouping axis still renders the hour map, ungrouped, rather than silently
// falling back to the lane time grid.
const hourMinuteLayout = $derived(
    isHourMap
        ? optimisticOverrides.size === 0 && acceptedHoursModel
        ? acceptedHoursModel.layout
        : layoutHourMinuteGrid(placedEntries, range.start, range.end, timeZone, {
            workingHoursStartMinutes: workingHoursStart,
            workingHoursEndMinutes: workingHoursEnd,
        })
        : undefined,
);
const monthCells = $derived(
    !isGantt && viewType === "month"
        ? optimisticOverrides.size === 0 && acceptedMonthModel ? acceptedMonthModel.cells
        : layoutMonthGrid(monthFilteredEntries, range.start, range.end)
        : undefined,
);

function canWriteEntry(entry: CalendarEntry): boolean {
    return !isReadOnly && catalogResultCurrent && mountedEntry === getCalendarMap(project, calendarId)
        && entryByKey.has(entry.key);
}

function isStartWritable(entry: CalendarEntry): boolean {
    return canWriteEntry(entry)
        && resolveCalendarEntryWritability(entry, settings, writableColumns).startWritable;
}
function isDurationWritable(entry: CalendarEntry): boolean {
    return canWriteEntry(entry)
        && resolveCalendarEntryWritability(entry, settings, writableColumns).durationWritable;
}
/**
 * Whether a delete affordance should show at all for `entry` — addressability
 * (source_kind/source_id present), not column writability: `assertWriteAllowed`
 * makes the final call once the user actually chooses a disposition.
 */
function isDeletable(entry: CalendarEntry): boolean {
    return canWriteEntry(entry) && Boolean(entry.sourceKind && entry.sourceId);
}

function isLaneWritable(entry: CalendarEntry): boolean {
    return canWriteEntry(entry) && isLaneDropWritable(entry, groupAxis, writableColumns);
}

/**
 * Whether double-clicking `entry` can lead anywhere (#4982): its
 * `sourceKind`/`sourceId` identity must resolve to a live outline item.
 * `source_kind` is a query-chosen literal, not an enum this component could
 * match against, so what makes a row "an outline item" is exactly that its
 * `source_id` names a node of the project tree — a table-derived row's id
 * never does, and neither does an item deleted since the query ran. Every
 * grid gates its own affordance on this, so a non-navigable row never
 * pretends otherwise.
 */
function isSourceNavigable(entry: CalendarEntry): boolean {
    return entry.sourceId !== undefined && isOutlineItemAddressable(project, entry.sourceId);
}

/**
 * Open the outline item behind `entry`. Recurrence occurrences carry the
 * source (or override) identity of the row they were expanded from, so this
 * follows `sourceId` like every other entry and never matches on title.
 */
function openEntrySource(entry: CalendarEntry): void {
    void navigateToOutlineItem(project, entry.sourceId);
}

function readSettingsFromMap(): CalendarSettings | undefined {
    const map = getCalendarMap(project, calendarId);
    if (!map) return undefined;
    const groupAxesValue = map.get("groupAxes");
    const laneOrderValue = map.get("laneOrder");
    return {
        name: String(map.get("name") ?? ""),
        query: String(map.get("query") ?? ""),
        viewType: String(map.get("viewType") ?? DEFAULT_CALENDAR_VIEW_TYPE),
        timezone: map.get("timezone") as string | undefined,
        roleTitle: map.get("roleTitle") as string | undefined,
        roleStart: map.get("roleStart") as string | undefined,
        roleAllDay: map.get("roleAllDay") as string | undefined,
        roleDuration: map.get("roleDuration") as string | undefined,
        roleDue: map.get("roleDue") as string | undefined,
        groupAxes: Array.isArray(groupAxesValue) ? Array.from(new Set(groupAxesValue)) : (groupAxesValue instanceof Y.Array ? Array.from(new Set(groupAxesValue.toArray())) : []),
        laneOrder: Array.isArray(laneOrderValue) ? Array.from(new Set(laneOrderValue)) : (laneOrderValue instanceof Y.Array ? Array.from(new Set(laneOrderValue.toArray())) : []),
        showEmptyLanes: map.get("showEmptyLanes") as boolean | undefined,
        weekStart: map.get("weekStart") as number | undefined,
        workingHoursStartMinutes: map.get("workingHoursStartMinutes") as number | undefined,
        workingHoursEndMinutes: map.get("workingHoursEndMinutes") as number | undefined,
        ganttScale: map.get("ganttScale") as string | undefined,
    };
}

let queryGeneration = $state(0);
const getQueryGeneration = () => queryGeneration;
let disposed = false;
const pendingPlacements = new SvelteMap<string, () => void>();

function advanceQueryGeneration(): number {
    return untrack(() => {
        queryGeneration++;
        for (const discard of pendingPlacements.values()) discard();
        pendingPlacements.clear();
        return queryGeneration;
    });
}
let requeryTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeCatalog: (() => void) | undefined;
// project/projectId/calendarId are static within the component lifecycle due
// to `{#key}` (a prop change remounts the whole view, per AGENTS.md §11).
// svelte-ignore state_referenced_locally
const pgSchema = projectSchemaName(projectId);
// svelte-ignore state_referenced_locally
const session = createTableEngineSession({ projectDoc: project.ydoc, projectId });

function publishAcceptedModel(currentSettings: CalendarSettings): void {
    if (!acceptedEvidence) return;
    const context = acceptedEvidence.context;
    const derived = deriveCalendarVisibleModel({
        authority: { current: true, result: acceptedEvidence.result, project },
        settings: currentSettings,
        context: { ...context,
            ...(context.viewType === "gantt" ? { collapsedEntryKeys: ganttCollapsedEntryKeys } : {}),
            ...(context.viewType === "month" ? { monthLaneFilter: monthLaneFilter ?? null } : {}) },
        numericGanttTickLabels: locale === undefined,
    });
    acceptedDayModel = undefined;
    acceptedDaysModel = undefined;
    acceptedHoursModel = undefined;
    acceptedMonthModel = undefined;
    acceptedGanttModel = undefined;
    if (!derived.ready) {
        onVisibleProjection?.(derived);
        return;
    }
    switch (derived.kind) {
        case "day": acceptedDayModel = derived.model; break;
        case "days": acceptedDaysModel = derived.model; break;
        case "hours": acceptedHoursModel = derived.model; break;
        case "month": acceptedMonthModel = derived.model; break;
        case "gantt": acceptedGanttModel = derived.model; break;
    }
    onVisibleProjection?.({ ready: true, projection: derived.model.projection });
}

function invalidateObservation(publishNonReady = hasAcceptedProjection(effectiveViewType)): void {
    acceptedEvidence = undefined;
    acceptedDayModel = undefined;
    acceptedHoursModel = undefined;
    acceptedDaysModel = undefined;
    acceptedMonthModel = undefined;
    acceptedGanttModel = undefined;
    if (publishNonReady) {
        onVisibleProjection?.({ ready: false, reason: "Accepted Calendar SQL evidence is stale or unavailable." });
    }
}

function invalidateResultAuthority(publishNonReady?: boolean) {
    catalogResultCurrent = false;
    deleteTarget = undefined;
    contextEntry = undefined;
    contextReturnFocus = undefined;
    invalidateObservation(publishNonReady);
}

function refreshNow() {
    invalidateResultAuthority();
    void runQuery();
}

async function runQuery() {
    if (disposed) return;
    clearTimeout(requeryTimer);
    requeryTimer = undefined;
    refreshPolicy.begin();
    const generation = advanceQueryGeneration();
    const isStale = () => generation !== queryGeneration || mountedEntry !== getCalendarMap(project, calendarId);

    // Extract derived variables to local variables before the await call to avoid
    // reading a derived belonging to a now-destroyed effect, which could result in stale values.
    const currentQuery = settings.query;
    const currentRange = queryRange;
    const currentTimeZone = timeZone;
    const currentSettings = settings;
    const currentRangeBounds = { startUtcMs: range.start, endUtcMs: range.end };
    const currentViewType = effectiveViewType;
    const currentContext: CalendarObservationContextV1 | undefined = hasAcceptedProjection(currentViewType)
        ? {
            version: 1,
            locale: locale ?? new Intl.DateTimeFormat().resolvedOptions().locale,
            timeZone: currentTimeZone,
            weekStart,
            viewType: currentViewType,
            anchorUtcMs,
            rangeStartUtcMs: currentRangeBounds.startUtcMs,
            rangeEndUtcMs: currentRangeBounds.endUtcMs,
            monthLaneFilter: currentViewType === "month" ? monthLaneFilter ?? null : null,
            collapsedEntryKeys: currentViewType === "gantt" ? [...ganttCollapsedEntryKeys] : [],
            ...(currentViewType === "gantt" ? { ganttScale } : {}),
        }
        : undefined;

    const outcome = await runCalendarQuery(
        session,
        pgSchema,
        currentQuery,
        currentRange,
        currentTimeZone,
        calendarRequiresExplicitAliases(project, calendarId),
        isStale,
        projectsOutlineItemId ? [ITEMS_RELATION_NAME] : undefined,
    );
    if (isStale()) return;
    awaitingViewResult = false;
    refreshPolicy.settle(outcome.result && currentQuery.trim() ? undefined : outcome.error || "No current SELECT");
    if (outcome.result) {
        result = outcome.result;
        queryError = undefined;
        catalogResultCurrent = true;
        if (currentContext) {
            acceptedEvidence = { result: outcome.result, context: currentContext };
            // Roles and other presentation settings do not require another
            // SQL execution. Use their latest committed value even when they
            // changed while this accepted query was in flight.
            publishAcceptedModel(settings);
        }
        // Reconcile dispatched edits with the projection as their rows return.
        optimisticOverrides = reconcileOptimisticOverrides(optimisticOverrides, buildCalendarEntries(result, currentSettings, currentTimeZone, project, currentRangeBounds));
    } else {
        catalogResultCurrent = false;
        queryError = outcome.error;
        if (currentContext) {
            invalidateObservation();
        }
    }
}

function scheduleRequery(
    invalidateCurrentResult = false,
    invalidateComparable = false,
    publishNonReady = hasAcceptedProjection(effectiveViewType),
) {
    if (disposed) return;
    refreshPolicy.begin();
    advanceQueryGeneration();
    if (invalidateCurrentResult) {
        invalidateResultAuthority(publishNonReady);
    } else if (invalidateComparable) {
        // Cancel an in-flight generation before the debounce. Its captured
        // range must never be paired with labels from the new navigation.
        invalidateObservation(publishNonReady);
    }
    if (requeryTimer !== undefined) clearTimeout(requeryTimer);
    requeryTimer = setTimeout(() => {
        requeryTimer = undefined;
        void runQuery();
    }, REQUERY_DEBOUNCE_MS);
}

function rangeChangedSince(previous: { start: number; end: number }): boolean {
    return range.start !== previous.start || range.end !== previous.end;
}

function refreshMirror() {
    const next = readSettingsFromMap();
    if (!next) return;
    const previousViewType = effectiveViewType;
    const previousRange = range;
    const queryChanged = next.query !== settings.query;
    const viewTypeChanged = next.viewType !== settings.viewType;
    const timezoneChanged = next.timezone !== settings.timezone;
    if (viewTypeChanged && !observationContext) ganttCollapsedEntryKeys = [];
    const ganttScaleChanged = next.ganttScale !== settings.ganttScale;
    const weekStartChanged = (effectiveViewType === "week" || effectiveViewType === "month") && !observationContext && next.weekStart !== settings.weekStart;
    settings = next;
    queryInput = next.query;
    const replacingView = isInitialSyncDone && previousViewType !== effectiveViewType;
    if (replacingView) awaitingViewResult = true;
    if (queryChanged || timezoneChanged) {
        scheduleRequery(true, true, [previousViewType, next.viewType].some(hasAcceptedProjection));
    } else if (viewTypeChanged || ganttScaleChanged || weekStartChanged) {
        scheduleRequery(replacingView || rangeChangedSince(previousRange), true, [previousViewType, next.viewType].some(hasAcceptedProjection));
    } else if (catalogResultCurrent && acceptedEvidence) {
        // Role/grouping/lane presentation changes reuse the accepted rows but
        // must rebuild both the production model and its projection.
        publishAcceptedModel(next);
    }
    if (!isInitialSyncDone) {
        isInitialSyncDone = true;
        if (!next.query) {
            showSettings = true;
        }
    }
}

/**
 * Switch the calendar's timezone; an empty value clears it back to
 * viewer-local. Pass the empty string through as-is rather than `undefined`
 * — `updateCalendar` only touches a field when the update object mentions it
 * (`!== undefined`), and uses an empty string as the "clear" signal
 * (`setOrClear`), so `{ timezone: undefined }` here would be silently
 * ignored instead of clearing anything.
 */
function commitTimezone(e: Event) {
    updateCalendar(project, calendarId, { timezone: (e.target as HTMLSelectElement).value });
}

const mirrorObserver = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => { if (!intervalOnly(events)) refreshMirror(); };

function commitQuery(e: Event) {
    const value = (e.target as HTMLInputElement).value;
    updateCalendar(project, calendarId, { query: value });
}

function setViewType(e: Event) {
    updateCalendar(project, calendarId, { viewType: (e.target as HTMLSelectElement).value });
}

function commitGanttScale(scale: GanttScale) {
    updateCalendar(project, calendarId, { ganttScale: scale });
}

function navigatePeriod(nextAnchorUtcMs: number) {
    const previousRange = range;
    anchorUtcMs = nextAnchorUtcMs;
    if (rangeChangedSince(previousRange)) {
        scheduleRequery(true);
    }
}
function goToday() {
    navigatePeriod(todayAnchor(timeZone, Date.now()));
}
function goPrev() {
    navigatePeriod(isGantt
        ? shiftGanttAnchor(anchorUtcMs, ganttScale, timeZone, -1)
        : shiftAnchor(anchorUtcMs, viewType, weekStart, timeZone, -1));
}
function goNext() {
    navigatePeriod(isGantt
        ? shiftGanttAnchor(anchorUtcMs, ganttScale, timeZone, 1)
        : shiftAnchor(anchorUtcMs, viewType, weekStart, timeZone, 1));
}

// The range boundaries are instants at the *calendar zone's* midnight, so
// the label must read them back in that zone; `toISOString` would name the
// UTC day, which is the previous one for any zone ahead of UTC.
const rangeLabel = $derived(
    formatCalendarRangeLabel(range.start, range.end, timeZone, locale),
);

// --- Write dispatch: drag/resize/keyboard all funnel through here. ---

function startColumn(): string | undefined {
    return settings.roleStart ? writableColumns.get(settings.roleStart) : undefined;
}
function durationColumn(): string | undefined {
    return settings.roleDuration ? writableColumns.get(settings.roleDuration) : undefined;
}

function previewStart(entry: CalendarEntry, newStartMs: number) {
    if (!isStartWritable(entry)) return;
    optimisticOverrides = setOptimisticOverride(optimisticOverrides, entry.key, { startMs: newStartMs });
}
function previewDuration(entry: CalendarEntry, newDurationMs: number) {
    if (!isDurationWritable(entry)) return;
    optimisticOverrides = setOptimisticOverride(optimisticOverrides, entry.key, { durationMs: newDurationMs });
}

function guardEntryWrite(isWritable: () => boolean, generation = queryGeneration) {
    return () => {
        if (generation !== queryGeneration || !isWritable()) {
            throw new Error("Calendar data changed before the edit could be applied");
        }
    };
}

// Invalidation discards a submitted preview that has yet to reach its effect.
// Once dispatched, keep the preview through the existing projection flush.
function trackPlacementWrite(entry: CalendarEntry, field: "startMs" | "durationMs" | "raw", isWritable: () => boolean) {
    const generation = queryGeneration;
    const guard = guardEntryWrite(isWritable, generation);
    const key = `${field}:${entry.key}`;
    const discard = () => {
        optimisticOverrides = clearOptimisticOverrideFields(optimisticOverrides, entry.key, [field]);
    };
    pendingPlacements.set(key, discard);
    return {
        beforeWrite() {
            guard();
            if (pendingPlacements.get(key) === discard) pendingPlacements.delete(key);
        },
        refuse(err: unknown) {
            if (generation !== queryGeneration) return;
            if (pendingPlacements.get(key) === discard) pendingPlacements.delete(key);
            discard();
            writeError = err instanceof Error ? err.message : String(err);
        },
    };
}

async function commitStart(entry: CalendarEntry, newStartMs: number) {
    const column = startColumn();
    if (!column || !isStartWritable(entry)) return;
    const write = trackPlacementWrite(entry, "startMs", () => isStartWritable(entry) && startColumn() === column);
    previewStart(entry, newStartMs);
    try {
        await writeCalendarEntryStart(session, entry, column, newStartMs, timeZone, write.beforeWrite);
        writeError = undefined;
    } catch (err) {
        write.refuse(err);
    }
}

async function commitDuration(entry: CalendarEntry, newDurationMs: number) {
    const column = durationColumn();
    if (!column || !isDurationWritable(entry)) return;
    const write = trackPlacementWrite(entry, "durationMs", () => isDurationWritable(entry) && durationColumn() === column);
    previewDuration(entry, newDurationMs);
    try {
        await writeCalendarEntryDuration(session, entry, column, newDurationMs, write.beforeWrite);
        writeError = undefined;
    } catch (err) {
        write.refuse(err);
    }
}

function cancelDrag(entry: CalendarEntry, kind: "move" | "resize" = "move") {
    optimisticOverrides = clearOptimisticOverrideFields(optimisticOverrides, entry.key, [
        kind === "move" ? "startMs" : "durationMs",
    ]);
}

// --- Gantt's own write: a parent roll-up bar has no start column of its
// own, so dragging it shifts every start-bearing descendant's own `start`
// directly (calendarGanttWrite.ts), never through the relation write path
// leaf bars use — see that module's header comment for why.

function subtreeShiftAnalysis(row: GanttRow): GanttSubtreeShiftAnalysis {
    // The SQL projection and its native binding must identify the reserved outline relation.
    if (!canWriteEntry(row.entry) || !result.relationBindings?.some(binding =>
        binding.sqlName === ITEMS_RELATION_NAME && binding.schemaName === pgSchema && binding.visible
    )) return { shiftable: false, members: [] };
    return analyzeGanttSubtreeShift(row, entryByKey, settings, writableColumns);
}

function commitSubtreeShift(row: GanttRow, deltaMs: number, analysis: GanttSubtreeShiftAnalysis, generation: number) {
    if (generation !== queryGeneration) return;
    const current = subtreeShiftAnalysis(row);
    if (!current.shiftable || current.members.length !== analysis.members.length
        || !current.members.every(({ key, itemId, startMs, allDay }, index) => {
            const member = analysis.members[index];
            return key === member.key && itemId === member.itemId && startMs === member.startMs && allDay === member.allDay;
        })) return;
    let next = optimisticOverrides;
    for (const member of analysis.members) {
        next = setOptimisticOverride(next, member.key, { startMs: member.startMs + deltaMs });
    }
    optimisticOverrides = next;
    try {
        applyGanttSubtreeShift(project, analysis.members, deltaMs, timeZone);
        writeError = undefined;
    } catch (err) {
        for (const member of analysis.members) {
            optimisticOverrides = clearOptimisticOverrideFields(optimisticOverrides, member.key, ["startMs"]);
        }
        writeError = err instanceof Error ? err.message : String(err);
    }
}

// --- New entry / delete: #4349. ---

function openCreateDialog() {
    createDefaultStartMs = anchorUtcMs;
    showCreateDialog = true;
}
function onEntryCreated() {
    showCreateDialog = false;
    writeError = undefined;
    scheduleRequery();
}
function onCreateCancelled() {
    showCreateDialog = false;
}

function requestDelete(entry: CalendarEntry) {
    if (!isDeletable(entry)) return;
    deleteTarget = { entry, generation: queryGeneration };
}
function requestContextDelete() {
    if (contextEntry) requestDelete(contextEntry);
}
function openEntryContextMenu(entry: CalendarEntry, event: MouseEvent | KeyboardEvent) {
    // Shift+right-click always yields to the browser's native context menu
    // (#5407): neither cancel the event nor open the entry menu. An
    // already-open entry menu is dismissed; the browser owns this gesture.
    // Keyboard activation carries no `button`, so Shift+F10 / ContextMenu keep
    // opening the application menu below.
    if (shouldYieldToNativeContextMenu(event)) {
        contextEntry = undefined;
        return;
    }
    if (!isDeletable(entry)) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    contextEntry = entry;
    contextReturnFocus = target.matches('[tabindex="0"]')
        ? target
        : target.querySelector<HTMLElement>('[tabindex="0"]') ?? target;
    contextMenuX = event instanceof MouseEvent && event.clientX > 0 ? event.clientX : rect.left + Math.min(24, rect.width / 2);
    contextMenuY = event instanceof MouseEvent && event.clientY > 0 ? event.clientY : rect.top + Math.min(24, rect.height / 2);
}
function closeEntryContextMenu() {
    contextEntry = undefined;
}
function onEntryDeleted(target: typeof deleteTarget) {
    if (deleteTarget === target) deleteTarget = undefined;
    writeError = undefined;
    scheduleRequery();
}
function onDeleteCancelled() {
    deleteTarget = undefined;
}

/**
 * Drop `entry` onto a lane (#4348). Mirror the target membership
 * optimistically: the Yjs -> PGlite projection is asynchronous, so waiting
 * for its query round-trip would leave a successfully dropped card in the
 * old lane. The next authoritative query result reconciles the mirror.
 */
async function commitLaneDrop(entry: CalendarEntry, laneValue: string | undefined, mode: "replace" | "add") {
    const axis = groupAxis;
    if (!axis || !isLaneWritable(entry)) return;
    const column = writableColumns.get(axis);
    if (!column) return;
    const write = trackPlacementWrite(entry, "raw", () => isLaneWritable(entry) && groupAxis === axis && writableColumns.get(axis) === column);
    const multiValued = isMultiValuedAxis(entry, axis);
    const currentValues = entryAxisValues(entry, axis).filter((value): value is string => value !== undefined);
    const nextValues = mode === "add" && laneValue !== undefined
        ? Array.from(new Set([...currentValues, laneValue]))
        : laneValue === undefined ? [] : [laneValue];
    const optimisticValue = multiValued ? JSON.stringify(nextValues) : laneValue;
    optimisticOverrides = setOptimisticOverride(optimisticOverrides, entry.key, {
        raw: { [axis]: optimisticValue },
    });
    try {
        await writeCalendarLaneDrop(session, entry, axis, column, laneValue, mode, write.beforeWrite);
        writeError = undefined;
        scheduleRequery();
    } catch (err) {
        write.refuse(err);
    }
}

onMount(() => {
    ensureCalendarUndoManager(project);
    refreshMirror();
    void runQuery();
    mountedEntry?.observeDeep(mirrorObserver);
    let initialCatalogState = true;
    unsubscribeCatalog = session.subscribeCatalog(state => {
        // The first replay is already covered by the initial run above.
        if (initialCatalogState) {
            initialCatalogState = false;
            return;
        }
        clearTimeout(requeryTimer);
        requeryTimer = undefined;
        advanceQueryGeneration();
        // Retain the intentionally stale rendered rows, but revoke the
        // comparable observation as soon as its catalog authority is lost.
        invalidateResultAuthority();
        if (state.status === "building") {
            refreshPolicy.begin();
            queryError = "SQL catalog is rebuilding";
        } else if (state.status === "error") {
            awaitingViewResult = false;
            queryError = state.message;
            refreshPolicy.settle(state.message);
        } else {
            scheduleRequery(true);
        }
    });
});

onDestroy(() => {
    disposed = true;
    if (requeryTimer !== undefined) clearTimeout(requeryTimer);
    advanceQueryGeneration();
    mountedEntry?.unobserveDeep(mirrorObserver);
    unsubscribeCatalog?.();
    session.dispose();
});
</script>

<div class="calendar-view" data-testid="calendar-view">
    {#if mountedEntry}
        <SelectRefreshControls policy={refreshPolicy} entry={mountedEntry} writable={!isReadOnly}
            run={refreshNow} />
    {/if}
    <div class="view-toolbar">
        <span class="calendar-name" data-testid="calendar-name">{settings.name}</span>
        <div class="nav-controls">
            <button type="button" data-testid="calendar-nav-prev" onclick={goPrev} aria-label="Previous period">‹</button>
            <button type="button" data-testid="calendar-nav-today" onclick={goToday}>Today</button>
            <button type="button" data-testid="calendar-nav-next" onclick={goNext} aria-label="Next period">›</button>
            <span class="range-label" data-testid="calendar-range-label">{rangeLabel}</span>
        </div>
        <select data-testid="calendar-view-type" aria-label={`${settings.name || "Calendar"} view`} value={effectiveViewType} onchange={setViewType}>
            {#each VIEW_TYPE_OPTIONS as opt (opt.value)}
                <option value={opt.value}>{opt.label}</option>
            {/each}
        </select>
        <button
            type="button"
            class:active={showSettings}
            aria-pressed={showSettings ? "true" : "false"}
            aria-controls="calendar-settings-panel"
            data-testid="calendar-toggle-settings"
            onclick={() => { showSettings = !showSettings; }}
        >Settings</button>
        <div class="undo-controls">
            <button type="button" data-testid="calendar-new-entry" onclick={openCreateDialog}>New entry</button>
            <button type="button" data-testid="calendar-undo" onclick={() => globalUndoRouter.undo()}>Undo</button>
            <button type="button" data-testid="calendar-redo" onclick={() => globalUndoRouter.redo()}>Redo</button>
        </div>
    </div>

    {#if showSettings}
        <section class="settings-panel" id="calendar-settings-panel" data-testid="calendar-settings-panel">
            <div class="view-toolbar">
                <label class="timezone-control">
                    <span>Timezone</span>
                    <select data-testid="calendar-timezone-select" value={settings.timezone ?? ""} onchange={commitTimezone}>
                        <option value="">Viewer-local ({resolveCalendarTimezone(undefined)})</option>
                        {#each timeZoneOptions as tz (tz)}
                            <option value={tz}>{tz}</option>
                        {/each}
                    </select>
                </label>
            </div>

            <label class="editor-label" for="calendar-query-input">Query (SELECT)</label>
            <input
                id="calendar-query-input"
                data-testid="calendar-query-input"
                type="text"
                spellcheck="false"
                value={queryInput}
                onchange={commitQuery}
            />

            <CalendarRoleEditor
                {project}
                {calendarId}
                query={settings.query}
                resultColumns={result.columns}
                roles={{
                    roleTitle: settings.roleTitle,
                    roleStart: settings.roleStart,
                    roleAllDay: settings.roleAllDay,
                    roleDuration: settings.roleDuration,
                    roleDue: settings.roleDue,
                    groupAxes: settings.groupAxes,
                    laneOrder: settings.laneOrder,
                    showEmptyLanes: settings.showEmptyLanes,
                }}
                {knownLaneValues}
            />
        </section>
    {/if}

    <div class="status-toolbar">
        <span class="active-timezone" data-testid="calendar-active-timezone">{timeZone}</span>
    </div>

    {#if queryError}
        <p class="error" data-testid="calendar-query-error">{queryError}</p>
    {/if}
    {#if !catalogResultCurrent && result.rows.length > 0}
        <p class="hint read-only-banner" data-testid="calendar-stale-result">Showing stale calendar data; editing is unavailable.</p>
    {/if}
    {#if writeError}
        <p class="error" data-testid="calendar-write-error">{writeError}</p>
    {/if}

    {#if !editability.editable}
        <p class="hint read-only-banner" data-testid="calendar-read-only-banner">{editability.readOnlyReason}</p>
    {/if}

    {#if awaitingViewResult}
        <p role="status">Loading calendar view…</p>
    {:else if isGantt}
        <CalendarGanttChart
            entries={placedEntries}
            {getQueryGeneration}
            acceptedModel={optimisticOverrides.size === 0 ? acceptedGanttModel : undefined}
            onCollapsedEntryKeysChange={(keys) => {
                ganttCollapsedEntryKeys = keys;
                if (catalogResultCurrent && acceptedEvidence) publishAcceptedModel(settings);
            }}
            groupAxes={settings.groupAxes}
            rangeStart={range.start}
            rangeEnd={range.end}
            ticks={ganttTicks}
            scale={ganttScale}
            {timeZone}
            initialCollapsedEntryKeys={ganttCollapsedEntryKeys}
            onScaleChange={commitGanttScale}
            isLeafStartWritable={isStartWritable}
            isLeafDurationWritable={isDurationWritable}
            analyzeSubtreeShift={subtreeShiftAnalysis}
            onLeafDragMove={previewStart}
            onLeafDragEnd={commitStart}
            onLeafDragCancel={cancelDrag}
            onLeafResizeMove={previewDuration}
            onLeafResizeEnd={commitDuration}
            onLeafKeyboardMove={commitStart}
            onSubtreeDragEnd={commitSubtreeShift}
            {isSourceNavigable}
            onOpenSource={openEntrySource}
            onEntryContextMenu={openEntryContextMenu}
            {isDeletable}
            onDeleteRequest={requestDelete}
        />
    {:else if hourMinuteLayout}
        <CalendarHourMinuteGrid
            layout={hourMinuteLayout}
            {getQueryGeneration}
            {timeZone}
            dayHeader={acceptedHoursModel?.dayHeader ?? computeDayHeaders(range.start, 1, timeZone, locale)[0]}
            {isStartWritable}
            {isDurationWritable}
            onDragMove={previewStart}
            onDragEnd={commitStart}
            onDragCancel={cancelDrag}
            onResizeMove={previewDuration}
            onResizeEnd={commitDuration}
            onKeyboardMove={commitStart}
            onKeyboardResize={commitDuration}
            {isDeletable}
            onDeleteRequest={requestDelete}
            {isSourceNavigable}
            onOpenSource={openEntrySource}
            onEntryContextMenu={openEntryContextMenu}
        />
    {:else if viewType === "month" && monthCells}
        {#if groupingActive}
            <label class="lane-filter-control">
                <span>Lane</span>
                <select
                    data-testid="calendar-month-lane-filter"
                    value={monthLaneFilter ?? ""}
                    onchange={(e) => {
                        const value = (e.target as HTMLSelectElement).value;
                        monthLaneFilter = value === "" ? undefined : value;
                        if (catalogResultCurrent && acceptedEvidence) publishAcceptedModel(settings);
                    }}
                >
                    <option value="">All lanes</option>
                    {#each monthLaneFilterOptions as label (label)}
                        <option value={label}>{label}</option>
                    {/each}
                </select>
            </label>
        {/if}
        <CalendarMonthGrid
            cells={monthCells}
            {getQueryGeneration}
            acceptedPresentation={optimisticOverrides.size === 0 ? acceptedMonthModel?.presentation : undefined}
            {weekStart}
            {timeZone}
            {locale}
            todayUtcMs={todayAnchor(timeZone, Date.now())}
            {isStartWritable}
            onDragEnd={commitStart}
            onKeyboardMove={commitStart}
            {isDeletable}
            onDeleteRequest={requestDelete}
            laneLabel={groupingActive ? laneLabelForEntry : undefined}
            {isSourceNavigable}
            onOpenSource={openEntrySource}
            onEntryContextMenu={openEntryContextMenu}
        />
    {:else if groupingActive && lanes}
        <CalendarLaneTimeGrid
            {lanes}
            acceptedBands={acceptedLaneBands}
            {timeZone}
            {getQueryGeneration}
            rangeStart={range.start}
            rangeEnd={range.end}
            workingHoursStartMinutes={acceptedDaysModel?.workingHoursStartMinutes ?? workingHoursStart}
            workingHoursEndMinutes={acceptedDaysModel?.workingHoursEndMinutes ?? workingHoursEnd}
            dayHeaders={acceptedDaysModel?.dayHeaders ?? computeDayHeaders(range.start, Math.round((range.end - range.start) / 86_400_000), timeZone, locale)}
            todayUtcMs={todayAnchor(timeZone, Date.now())}
            {isStartWritable}
            {isDurationWritable}
            {isLaneWritable}
            onDragMove={previewStart}
            onDragEnd={commitStart}
            onDragCancel={cancelDrag}
            onResizeMove={previewDuration}
            onResizeEnd={commitDuration}
            onKeyboardMove={commitStart}
            onKeyboardResize={commitDuration}
            onLaneDrop={commitLaneDrop}
            {isDeletable}
            onDeleteRequest={requestDelete}
            {isSourceNavigable}
            onOpenSource={openEntrySource}
            onEntryContextMenu={openEntryContextMenu}
        />
    {:else if timeGridLayout}
        <CalendarTimeGrid
            layout={timeGridLayout}
            {timeZone}
            {getQueryGeneration}
            rangeStart={range.start}
            workingHoursStartMinutes={acceptedTimeGridModel?.workingHoursStartMinutes ?? workingHoursStart}
            workingHoursEndMinutes={acceptedTimeGridModel?.workingHoursEndMinutes ?? workingHoursEnd}
            dayHeaders={acceptedTimeGridModel
                ? acceptedTimeGridModel.dayHeaders
                : computeDayHeaders(range.start, timeGridLayout.dayCount, timeZone, locale)}
            todayUtcMs={todayAnchor(timeZone, Date.now())}
            {isStartWritable}
            {isDurationWritable}
            onDragMove={previewStart}
            onDragEnd={commitStart}
            onDragCancel={cancelDrag}
            onResizeMove={previewDuration}
            onResizeEnd={commitDuration}
            onKeyboardMove={commitStart}
            onKeyboardResize={commitDuration}
            {isDeletable}
            onDeleteRequest={requestDelete}
            {isSourceNavigable}
            onOpenSource={openEntrySource}
            onEntryContextMenu={openEntryContextMenu}
        />
    {/if}
</div>

{#if contextEntry}
    <CalendarEntryContextMenu
        x={contextMenuX}
        y={contextMenuY}
        entryTitle={contextEntry.title}
        returnFocus={contextReturnFocus}
        onDelete={requestContextDelete}
        onClose={closeEntryContextMenu}
    />
{/if}

{#if showCreateDialog}
    <CalendarCreateEntryDialog
        {project}
        projectId={projectId ?? pgSchema}
        resolver={session}
        defaultStartMs={createDefaultStartMs}
        defaultAllDay={viewType === "month"}
        {timeZone}
        onCreated={onEntryCreated}
        onCancel={onCreateCancelled}
    />
{/if}

{#if deleteTarget}
    {@const target = deleteTarget}
    <CalendarDeleteEntryDialog
        {project}
        resolver={session}
        entry={target.entry}
        writable={isDeletable(target.entry) && target.generation === queryGeneration}
        beforeWrite={guardEntryWrite(() => deleteTarget === target && isDeletable(target.entry), target.generation)}
        onDeleted={() => onEntryDeleted(target)}
        onCancel={onDeleteCancelled}
    />
{/if}

<style>
.calendar-view {
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 100%;
}

.view-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
}

.calendar-name {
    font-weight: 600;
    color: #111827;
}

.nav-controls {
    display: flex;
    align-items: center;
    gap: 4px;
}

.range-label {
    font-size: 0.75rem;
    color: #6b7280;
    margin-left: 6px;
}

.undo-controls {
    display: flex;
    gap: 4px;
}

.nav-controls button,
.undo-controls button,
.view-toolbar > button {
    border: 1px solid #d1d5db;
    border-radius: 4px;
    background: white;
    padding: 2px 10px;
    cursor: pointer;
    font-size: 0.8rem;
    position: relative;
}

.nav-controls button::before,
.undo-controls button::before,
.view-toolbar > button::before {
    content: "";
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    min-width: 24px;
    min-height: 24px;
    width: 100%;
    height: 100%;
}

:global(.view-toolbar > button.active) {
    background: #2563eb;
    border-color: #2563eb;
    color: white;
}

:global(.settings-panel) {
    display: flex;
    flex-direction: column;
    gap: 8px;
    border: 1px solid #e5e7eb;
    border-radius: 4px;
    padding: 8px;
    background: #fafafa;
}

.read-only-banner {
    background: #fef3c7;
    border: 1px solid #fcd34d;
    color: #92400e;
    border-radius: 4px;
    padding: 6px 8px;
    font-size: 0.8rem;
    margin: 0 0 4px;
}

.status-toolbar {
    display: flex;
    align-items: center;
    padding-left: 8px;
}

.timezone-control {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
    color: #374151;
}

.timezone-control select {
    font-size: 0.8rem;
}

.lane-filter-control {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
    color: #374151;
}

.active-timezone {
    font-size: 0.8rem;
    color: #6b7280;
}

.editor-label {
    font-size: 0.75rem;
    font-weight: 600;
    color: #374151;
    margin: 4px 0 0;
}

input,
select {
    border: 1px solid #d1d5db;
    border-radius: 4px;
    padding: 4px 6px;
    font-size: 0.85rem;
    background: white;
}

.error {
    color: #dc2626;
    font-size: 0.85rem;
    margin: 0;
}

.hint {
    color: #6b7280;
    font-size: 0.8rem;
    margin: 0;
}
</style>
