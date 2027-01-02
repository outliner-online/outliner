<script lang="ts">
// Gantt view (#4350): one row per entry, a bar spanning start to derived
// end, nested by the outline hierarchy, across a horizontal axis whose
// granularity is a view setting (day/week/month/quarter). Shares the parent
// CalendarView's write dispatch, writability rule and optimistic-placement
// model with the time-grid views (#4347) for a leaf bar; the one write this
// view adds is the parent roll-up's subtree shift (calendarGanttWrite.ts),
// gated by `analyzeSubtreeShift` and batched as a single undo entry.
//
// Collapse/expand state is per-viewer, local `$state` — never written to the
// project doc (§6.7): folding a subtree here must not fold it for anyone
// else, and it is not worth an undo entry.

import { onDestroy, untrack } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { formatDragMoveLabel, formatDragResizeLabel, formatSubtreeShiftLabel } from "../../services/calendar/calendarDragLabel";
import type { CalendarEntry } from "../../services/calendar/calendarEntries";
import { type GanttRow, layoutGantt } from "../../services/calendar/calendarGanttLayout";
import type { GanttSubtreeShiftAnalysis } from "../../services/calendar/calendarGanttWrite";
import type { GanttScale, GanttTick } from "../../services/calendar/calendarGridRange";
import type { CalendarGanttVisibleModel } from "$shared/notifications/calendarGanttVisibleModel";
import { GANTT_GROUPED_HINT, GANTT_SCALE_OPTIONS, presentGanttRow } from "$shared/services/calendarGanttPresentation";
import CalendarDragTooltip from "./CalendarDragTooltip.svelte";

const ROW_HEIGHT_PX = 28;
const LABEL_COLUMN_PX = 220;
const DAY_MS = 86_400_000;



interface Props {
    entries: CalendarEntry[];
    acceptedModel?: CalendarGanttVisibleModel;
    onCollapsedEntryKeysChange?: (keys: string[]) => void;
    groupAxes: string[];
    rangeStart: number;
    rangeEnd: number;
    ticks: GanttTick[];
    scale: GanttScale;
    /** The calendar's own timezone (§6.5) — the drag tooltip formats in it, never viewer-local. */
    timeZone: string;
    getQueryGeneration?: () => number;
    initialCollapsedEntryKeys?: readonly string[];
    onScaleChange: (scale: GanttScale) => void;
    isLeafStartWritable: (entry: CalendarEntry) => boolean;
    isLeafDurationWritable: (entry: CalendarEntry) => boolean;
    analyzeSubtreeShift: (row: GanttRow) => GanttSubtreeShiftAnalysis;
    onLeafDragMove: (entry: CalendarEntry, newStartMs: number) => void;
    onLeafDragEnd: (entry: CalendarEntry, newStartMs: number) => void;
    onLeafDragCancel: (entry: CalendarEntry, kind: "move" | "resize") => void;
    onLeafResizeMove: (entry: CalendarEntry, newDurationMs: number) => void;
    onLeafResizeEnd: (entry: CalendarEntry, newDurationMs: number) => void;
    onLeafKeyboardMove: (entry: CalendarEntry, newStartMs: number) => void;
    onSubtreeDragEnd: (row: GanttRow, deltaMs: number, analysis: GanttSubtreeShiftAnalysis, generation: number) => void;
    /**
     * True when double-clicking a row would reach an outline item (#4982).
     * A roll-up row is navigable on exactly the same terms as a leaf: its bar
     * is synthetic, but the entry under it is a concrete parent item.
     */
    isSourceNavigable?: (entry: CalendarEntry) => boolean;
    /** Open the outline item behind `entry`; the parent owns page resolution and routing. */
    onOpenSource?: (entry: CalendarEntry) => void;
    isDeletable?: (entry: CalendarEntry) => boolean;
    onDeleteRequest?: (entry: CalendarEntry) => void;
    onEntryContextMenu?: (entry: CalendarEntry, event: MouseEvent | KeyboardEvent) => void;
}

let {
    entries,
    acceptedModel,
    onCollapsedEntryKeysChange,
    groupAxes,
    rangeStart,
    rangeEnd,
    ticks,
    scale,
    timeZone,
    getQueryGeneration = () => 0,
    initialCollapsedEntryKeys = [],
    onScaleChange,
    isLeafStartWritable,
    isLeafDurationWritable,
    analyzeSubtreeShift,
    onLeafDragMove,
    onLeafDragEnd,
    onLeafDragCancel,
    onLeafResizeMove,
    onLeafResizeEnd,
    onLeafKeyboardMove,
    onSubtreeDragEnd,
    isSourceNavigable = () => false,
    onOpenSource,
    isDeletable = () => false,
    onDeleteRequest,
    onEntryContextMenu,
}: Props = $props();

/** Pointer travel below this is a click, not a drag (#4982). */
const CLICK_TOLERANCE_PX = 4;

const collapsedKeys = new SvelteSet<string>(untrack(() => initialCollapsedEntryKeys));

/**
 * Double-click opens the row's source item. Stopped here so it never reaches
 * the outliner item hosting this calendar block.
 */
function onRowDoubleClick(row: GanttRow, e: MouseEvent) {
    if (!isSourceNavigable(row.entry)) return;
    e.preventDefault();
    e.stopPropagation();
    onOpenSource?.(row.entry);
}

const layout = $derived(acceptedModel?.layout ?? layoutGantt(entries, groupAxes, collapsedKeys));
const renderedTicks = $derived(acceptedModel?.ticks ?? ticks);

function rowPresentation(row: GanttRow, order: number, lane?: number) {
    const accepted = lane === undefined ? acceptedModel?.rowPresentations[order]
        : acceptedModel?.laneRowPresentations[lane]?.[order];
    return accepted ?? presentGanttRow(row, rangeStart, rangeEnd);
}

function toggleCollapse(key: string) {
    if (collapsedKeys.has(key)) collapsedKeys.delete(key);
    else collapsedKeys.add(key);
    onCollapsedEntryKeysChange?.([...collapsedKeys]);
}

function tickFraction(tick: GanttTick): number {
    return (tick.startUtcMs - rangeStart) / (rangeEnd - rangeStart);
}

type DragPlan =
    | { kind: "leaf-move"; originStartMs: number; }
    | { kind: "leaf-resize"; originDurationMs: number; }
    | { kind: "subtree-move"; analysis: GanttSubtreeShiftAnalysis; };

let drag = $state.raw<(DragPlan & {
    row: GanttRow;
    pointerId: number;
    startClientX: number;
    generation: number;
    capture: HTMLElement;
})>();
// Destination tooltip (#4535): always the day-snapped value a release would
// commit, never the raw pointer position.
let dragLabel = $state<string | undefined>(undefined);
let pointerX = $state(0);
let pointerY = $state(0);
let subtreePreviewDeltaMs = $state<number | undefined>(undefined);
let subtreePreviewRowKey = $state<string | undefined>(undefined);

$effect(() => {
    const generation = getQueryGeneration();
    untrack(() => {
        if (drag && drag.generation !== generation) cancelDrag();
    });
});
onDestroy(cancelDrag);

// Every row's `.timeline-cell` shares one horizontal layout (a single
// column to the right of the fixed-width label column), so any one of them
// has the same pixel width — binding the last-rendered row's element here is
// enough to measure it; there is no need to track the specific row being
// dragged.
let timelineEl: HTMLDivElement | undefined = $state();

function msPerPixel(): number {
    if (!timelineEl) return DAY_MS / 40;
    const width = timelineEl.getBoundingClientRect().width || 1;
    return (rangeEnd - rangeStart) / width;
}

function snapToDay(deltaMs: number): number {
    return Math.round(deltaMs / DAY_MS) * DAY_MS;
}

/**
 * The whole-day duration a resize would commit. The *result* is snapped, not
 * just the pointer delta: an entry that arrived here with a sub-day length
 * would otherwise keep that remainder forever, and this axis — like the
 * label it feeds — only speaks in whole days.
 */
function snappedDurationMs(originDurationMs: number, rawDeltaMs: number): number {
    return Math.max(DAY_MS, snapToDay(originDurationMs + rawDeltaMs));
}

function beginLeafDrag(row: GanttRow, e: PointerEvent) {
    if (e.button !== 0) return;
    if (row.isRollup || row.barStartMs === undefined || !isLeafStartWritable(row.entry)) return;
    startDrag(row, e, { kind: "leaf-move", originStartMs: row.barStartMs });
}

function beginLeafResize(row: GanttRow, e: PointerEvent) {
    if (e.button !== 0) return;
    if (row.isRollup || row.barStartMs === undefined || row.barEndMs === undefined || !isLeafDurationWritable(row.entry)) return;
    startDrag(row, e, { kind: "leaf-resize", originDurationMs: row.barEndMs - row.barStartMs });
}

function beginSubtreeDrag(row: GanttRow, e: PointerEvent) {
    if (e.button !== 0) return;
    if (!row.isRollup) return;
    const analysis = analyzeSubtreeShift(row);
    if (!analysis.shiftable || analysis.members.length === 0) return;
    startDrag(row, e, { kind: "subtree-move", analysis });
}

function startDrag(row: GanttRow, e: PointerEvent, plan: DragPlan) {
    if (e.pointerType === "mouse") e.preventDefault();
    e.stopPropagation();
    const capture = e.currentTarget as HTMLElement;
    capture.setPointerCapture(e.pointerId);
    drag = { ...plan, row, capture, pointerId: e.pointerId, startClientX: e.clientX, generation: getQueryGeneration() };
}

function onPointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.generation !== getQueryGeneration()) return cancelDrag();
    const rawDeltaMs = (e.clientX - drag.startClientX) * msPerPixel();
    pointerX = e.clientX;
    pointerY = e.clientY;

    if (drag.kind === "leaf-resize") {
        const newDuration = snappedDurationMs(drag.originDurationMs, rawDeltaMs);
        dragLabel = formatDragResizeLabel(drag.row.entry, newDuration, timeZone, {
            granularity: "day",
            startMs: drag.row.barStartMs,
        });
        onLeafResizeMove(drag.row.entry, newDuration);
        return;
    }

    const deltaMs = snapToDay(rawDeltaMs);
    if (drag.kind === "leaf-move") {
        const newStartMs = drag.originStartMs + deltaMs;
        dragLabel = formatDragMoveLabel(drag.row.entry, newStartMs, timeZone, { granularity: "day" });
        onLeafDragMove(drag.row.entry, newStartMs);
    } else {
        // A roll-up bar spans its descendants, so the subtree's new start is
        // the bar's own start shifted — falling back to the earliest member
        // for a row whose bar is off-range and therefore unplaced.
        const subtreeStartMs = drag.row.barStartMs ?? Math.min(...drag.analysis.members.map((m) => m.startMs));
        dragLabel = formatSubtreeShiftLabel(deltaMs, subtreeStartMs + deltaMs, timeZone);
        // A leaf drag is previewed through the optimistic override, never through this shift.
        subtreePreviewRowKey = drag.row.key;
        subtreePreviewDeltaMs = deltaMs;
    }
}

function endDrag(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (drag.generation !== getQueryGeneration()) return cancelDrag();
    const rawDeltaMs = (e.clientX - drag.startClientX) * msPerPixel();

    // A move that never travelled is a click, not a drag: releasing it must
    // not commit the start the bar already has, and the second press of a
    // double-click (#4982) must not either. A leaf *resize* release still
    // commits, which is how a sub-day length gets snapped onto this axis.
    if (drag.kind !== "leaf-resize" && Math.abs(e.clientX - drag.startClientX) <= CLICK_TOLERANCE_PX) {
        return cancelDrag();
    }

    if (drag.kind === "leaf-resize") {
        onLeafResizeEnd(drag.row.entry, snappedDurationMs(drag.originDurationMs, rawDeltaMs));
    } else if (drag.kind === "leaf-move") {
        onLeafDragEnd(drag.row.entry, drag.originStartMs + snapToDay(rawDeltaMs));
    } else {
        const deltaMs = snapToDay(rawDeltaMs);
        if (deltaMs !== 0) onSubtreeDragEnd(drag.row, deltaMs, drag.analysis, drag.generation);
    }

    clearDrag();
}

function clearDrag() {
    subtreePreviewRowKey = undefined;
    subtreePreviewDeltaMs = undefined;
    drag = undefined;
    dragLabel = undefined;
}

function cancelDrag() {
    if (!drag) return;
    const { kind, row, capture, pointerId } = drag;
    clearDrag();
    if (capture.hasPointerCapture(pointerId)) capture.releasePointerCapture(pointerId);
    if (kind !== "subtree-move") onLeafDragCancel(row.entry, kind === "leaf-move" ? "move" : "resize");
}

function onPointerCancel(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    cancelDrag();
}

/** Keyboard: Left/Right shift a writable leaf bar or a shiftable subtree by one day. */
function onRowKeydown(row: GanttRow, e: KeyboardEvent) {
    if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && isDeletable(row.entry)) {
        onEntryContextMenu?.(row.entry, e);
        return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && isDeletable(row.entry)) {
        e.preventDefault();
        onDeleteRequest?.(row.entry);
        return;
    }
    let deltaMs: number;
    if (e.key === "ArrowLeft") deltaMs = -DAY_MS;
    else if (e.key === "ArrowRight") deltaMs = DAY_MS;
    else return;

    if (row.isRollup) {
        const analysis = analyzeSubtreeShift(row);
        if (!analysis.shiftable || analysis.members.length === 0) return;
        e.preventDefault();
        onSubtreeDragEnd(row, deltaMs, analysis, getQueryGeneration());
        return;
    }

    if (row.barStartMs === undefined || !isLeafStartWritable(row.entry)) return;
    e.preventDefault();
    onLeafKeyboardMove(row.entry, row.barStartMs + deltaMs);
}

function barLeftPct(row: GanttRow, order: number, lane?: number): number {
    const presentation = rowPresentation(row, order, lane);
    if (!presentation.barInRange) return 0;
    const shift = subtreePreviewRowKey === row.key && subtreePreviewDeltaMs !== undefined ? subtreePreviewDeltaMs / (rangeEnd - rangeStart) : 0;
    return Math.max(0, (presentation.barStartFraction + shift) * 100);
}

function barWidthPct(row: GanttRow, order: number, lane?: number): number {
    return rowPresentation(row, order, lane).barWidthPct;
}

</script>

<svelte:window onpointermove={onPointerMove} onpointerup={endDrag} onpointercancel={onPointerCancel} />

<div class="gantt-chart" class:dragging={drag !== undefined} data-testid="calendar-gantt-chart">
    <div class="gantt-toolbar">
        <label class="scale-control">
            <span>Scale</span>
            <select
                data-testid="calendar-gantt-scale"
                value={scale}
                onchange={(e) => onScaleChange((e.target as HTMLSelectElement).value as GanttScale)}
            >
                {#each GANTT_SCALE_OPTIONS as opt (opt.value)}
                    <option value={opt.value}>{opt.label}</option>
                {/each}
            </select>
        </label>
        {#if layout.grouped}
            <span class="grouped-hint" data-testid="calendar-gantt-grouped-hint">
                {GANTT_GROUPED_HINT}
            </span>
        {/if}
    </div>

    <div class="gantt-header">
        <div class="label-column-header" style={`width: ${LABEL_COLUMN_PX}px`}></div>
        <div class="tick-header">
            {#each renderedTicks as tick (tick.startUtcMs)}
                <div class="tick-label" style={`left: ${tickFraction(tick) * 100}%`}>{tick.label}</div>
            {/each}
        </div>
    </div>

    <div class="gantt-body">
        {#if layout.grouped}
            {#each layout.lanes ?? [] as lane, laneIndex (lane.key ?? "\0null")}
                <div class="lane-section">
                    <div class="lane-header" data-testid={`calendar-gantt-lane-${lane.key ?? "none"}`}>
                        {lane.key ?? "(none)"}
                    </div>
                    {#each lane.rows as row, order (row.key)}
                        {@render ganttRow(row, order, laneIndex)}
                    {/each}
                </div>
            {/each}
        {:else}
            {#each layout.rows ?? [] as row, order (row.key)}
                {@render ganttRow(row, order, undefined)}
            {/each}
        {/if}
    </div>
</div>

{#if dragLabel}
    <CalendarDragTooltip label={dragLabel} clientX={pointerX} clientY={pointerY} />
{/if}

{#snippet ganttRow(row: GanttRow, order: number, lane: number | undefined)}
    <div class="gantt-row" style={`height: ${ROW_HEIGHT_PX}px`} data-testid={`calendar-gantt-row-${row.key}`}>
        <div class="label-cell" style={`width: ${LABEL_COLUMN_PX}px; padding-left: ${rowPresentation(row, order, lane).labelPaddingPx}px`}>
            {#if row.hasChildren}
                <button
                    type="button"
                    class="collapse-toggle"
                    data-testid={`calendar-gantt-collapse-${row.key}`}
                    aria-label={row.collapsed ? `Expand ${row.entry.title}` : `Collapse ${row.entry.title}`}
                    onclick={() => toggleCollapse(row.key)}
                >{row.collapsed ? "▸" : "▾"}</button>
            {/if}
            <span class="label-text">{row.entry.title}</span>
        </div>
        <div class="timeline-cell" bind:this={timelineEl}>
            {#if row.barStartMs !== undefined}
                <div
                    role="button"
                    tabindex="0"
                    class="gantt-bar"
                    class:rollup={row.isRollup}
                    class:not-writable={!row.isRollup && !isLeafStartWritable(row.entry)}
                    data-testid={`calendar-gantt-bar-${row.key}`}
                    data-navigable={isSourceNavigable(row.entry) ? "true" : undefined}
                    style={`left: ${barLeftPct(row, order, lane)}%; width: ${barWidthPct(row, order, lane)}%`}
                    onpointerdown={(e) => row.isRollup ? beginSubtreeDrag(row, e) : beginLeafDrag(row, e)}
                    onkeydown={(e) => onRowKeydown(row, e)}
                    ondblclick={(e) => onRowDoubleClick(row, e)}
                    oncontextmenu={(e) => onEntryContextMenu?.(row.entry, e)}
                >
                    <span class="bar-title">{row.entry.title}</span>
                    {#if !row.isRollup && isLeafDurationWritable(row.entry)}
                        <div
                            role="separator"
                            aria-label={`Resize ${row.entry.title}`}
                            class="resize-handle"
                            data-testid={`calendar-gantt-resize-${row.key}`}
                            onpointerdown={(e) => beginLeafResize(row, e)}
                        ></div>
                    {/if}
                </div>
            {:else if row.startPointMs !== undefined && rowPresentation(row, order, lane).startPointPct !== undefined}
                <div
                    class="start-point"
                    role="button"
                    tabindex="0"
                    data-testid={`calendar-gantt-point-${row.key}`}
                    data-navigable={isSourceNavigable(row.entry) ? "true" : undefined}
                    style={`left: ${rowPresentation(row, order, lane).startPointPct}%`}
                    ondblclick={(e) => onRowDoubleClick(row, e)}
                    onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") onRowDoubleClick(row, e as unknown as MouseEvent); }}
                    oncontextmenu={(e) => onEntryContextMenu?.(row.entry, e)}
                >● {row.entry.title}</div>
            {/if}
            {#if row.dueMarkerMs !== undefined && rowPresentation(row, order, lane).duePct !== undefined}
                <div
                    class="due-marker"
                    role="button"
                    tabindex="0"
                    data-testid={`calendar-gantt-milestone-${row.key}`}
                    data-navigable={isSourceNavigable(row.entry) ? "true" : undefined}
                    style={`left: ${rowPresentation(row, order, lane).duePct}%`}
                    ondblclick={(e) => onRowDoubleClick(row, e)}
                    onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") onRowDoubleClick(row, e as unknown as MouseEvent); }}
                    oncontextmenu={(e) => onEntryContextMenu?.(row.entry, e)}
                >◆</div>
            {/if}
        </div>
    </div>
{/snippet}

<style>
:global(.dragging), :global(.dragging *) {
    -webkit-user-select: none !important;
    user-select: none !important;
}

.gantt-chart {
    display: flex;
    flex-direction: column;
    border: 1px solid #e5e7eb;
    border-radius: 4px;
    overflow: hidden;
    overflow-x: auto;
    overscroll-behavior-x: contain;
}

.gantt-toolbar {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 4px 8px;
    border-bottom: 1px solid #e5e7eb;
    background: #f9fafb;
}

.scale-control {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.8rem;
    color: #374151;
}

.grouped-hint {
    font-size: 0.75rem;
    color: #92400e;
}

.gantt-header {
    display: flex;
    border-bottom: 1px solid #e5e7eb;
}

.label-column-header {
    flex: none;
    border-right: 1px solid #e5e7eb;
}

.tick-header {
    position: relative;
    flex: 1;
    height: 22px;
    overflow: hidden;
}

.tick-label {
    position: absolute;
    top: 0;
    font-size: 0.65rem;
    color: #6b7280;
    padding-left: 2px;
    border-left: 1px solid #f3f4f6;
    white-space: nowrap;
}

.gantt-body {
    max-height: 480px;
    overflow-y: auto;
    overflow-x: hidden;
}

.lane-header {
    padding: 3px 8px;
    font-size: 0.75rem;
    font-weight: 600;
    color: #374151;
    background: #f3f4f6;
}

.gantt-row {
    display: flex;
    border-bottom: 1px solid #f3f4f6;
    box-sizing: border-box;
}

.label-cell {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 0.75rem;
    box-sizing: border-box;
    border-right: 1px solid #f3f4f6;
    overflow: hidden;
}

.collapse-toggle {
    border: none;
    background: none;
    cursor: pointer;
    font-size: 0.7rem;
    padding: 0;
    color: #6b7280;
}

.label-text {
    -webkit-user-select: none;
    user-select: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.timeline-cell {
    position: relative;
    flex: 1;
}

.gantt-bar {
    -webkit-user-select: none;
    user-select: none;
    position: absolute;
    top: 4px;
    height: calc(100% - 8px);
    background: #2563eb;
    color: white;
    border-radius: 3px;
    font-size: 0.7rem;
    padding: 2px 4px;
    box-sizing: border-box;
    overflow: hidden;
    white-space: nowrap;
    cursor: grab;
    touch-action: none;
}

.gantt-bar.rollup {
    background: #4b5563;
    cursor: grab;
}

.gantt-bar.not-writable {
    background: #9ca3af;
    cursor: default;
}

.bar-title {
    pointer-events: none;
}

.resize-handle {
    -webkit-user-select: none;
    user-select: none;
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    width: 6px;
    cursor: ew-resize;
    touch-action: none;
}

.start-point,
.due-marker {
    position: absolute;
    top: 4px;
    font-size: 0.7rem;
    color: #b45309;
    white-space: nowrap;
}

.due-marker {
    color: #b91c1c;
}
</style>
