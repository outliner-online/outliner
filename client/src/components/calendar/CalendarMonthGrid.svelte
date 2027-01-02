<script lang="ts">
// Month view (#4347): a 7-column grid of day cells (already padded to whole
// weeks by calendarGridRange.ts's "month" range). Entries render inline per
// cell (calendarMonthGridLayout.ts already placed an all-day entry in every
// cell it covers); dragging a card between cells writes its start *date*
// only — a month cell has no time-of-day axis, so a timed entry keeps its
// original wall-clock time-of-day and only its calendar date moves.

import { formatDragMoveLabel } from "../../services/calendar/calendarDragLabel";
import type { CalendarEntry } from "../../services/calendar/calendarEntries";
import { type CalendarMonthPresentation, type MonthCell, monthCellDateLabel, monthChipPresentation, monthMilestoneLabel, monthWeekdayHeaders } from "../../services/calendar/calendarMonthGridLayout";
import CalendarDragTooltip from "./CalendarDragTooltip.svelte";

const DAY_MS = 86_400_000;

interface Props {
    cells: MonthCell[];
    acceptedPresentation?: CalendarMonthPresentation;
    weekStart: number;
    todayUtcMs?: number;
    /** The calendar's own timezone (§6.5) — the drag tooltip formats in it, never viewer-local. */
    timeZone: string;
    getQueryGeneration?: () => number;
    locale?: string;
    isStartWritable: (entry: CalendarEntry) => boolean;
    onDragEnd: (entry: CalendarEntry, newStartMs: number) => void;
    onKeyboardMove: (entry: CalendarEntry, newStartMs: number) => void;
    onDeleteRequest?: (entry: CalendarEntry) => void;
    isDeletable?: (entry: CalendarEntry) => boolean;
    /**
     * A lane is "not a layout" in month view (docs/crdt-sql-architecture.md
     * §6.3) — grouping shows up as a colour per entry instead. Absent when no
     * grouping axis is assigned.
     */
    laneLabel?: (entry: CalendarEntry) => string;
    /** True when double-clicking `entry` would reach an outline item (#4982). */
    isSourceNavigable?: (entry: CalendarEntry) => boolean;
    /** Open the outline item behind `entry`; the parent owns page resolution and routing. */
    onOpenSource?: (entry: CalendarEntry) => void;
    onEntryContextMenu?: (entry: CalendarEntry, event: MouseEvent | KeyboardEvent) => void;
}

let {
    cells,
    acceptedPresentation,
    weekStart,
    todayUtcMs,
    timeZone,
    getQueryGeneration = () => 0,
    locale,
    isStartWritable,
    onDragEnd,
    onKeyboardMove,
    onDeleteRequest,
    isDeletable = () => false,
    laneLabel,
    isSourceNavigable = () => false,
    onOpenSource,
    onEntryContextMenu,
}: Props = $props();

const weekdayHeaders = $derived(
    acceptedPresentation?.weekdayHeaders ?? monthWeekdayHeaders(weekStart, locale),
);

function chipPresentation(entry: CalendarEntry, dayIndex: number, order: number) {
    return acceptedPresentation?.chipsByCell[dayIndex]?.[order] ?? monthChipPresentation(laneLabel?.(entry), isStartWritable(entry));
}

function timeOfDayMs(startMs: number): number {
    return ((startMs % DAY_MS) + DAY_MS) % DAY_MS;
}

/**
 * The start `entry` would land on if dropped in `cell`: the cell's date,
 * plus the entry's own preserved time-of-day when it is a timed entry.
 * Undefined when the drop is not writable, which is also when the
 * destination tooltip must stay hidden.
 */
function destinationStartMs(entry: CalendarEntry, cell: MonthCell): number | undefined {
    if (!isStartWritable(entry) || entry.startMs === undefined) return undefined;
    return entry.allDay ? cell.dateUtcMs : cell.dateUtcMs + timeOfDayMs(entry.startMs);
}

function onDropOnCell(entry: CalendarEntry, cell: MonthCell) {
    const newStart = destinationStartMs(entry, cell);
    if (newStart === undefined) return;
    onDragEnd(entry, newStart);
}

function keyToDeltaDays(key: string): number | undefined {
    if (key === "ArrowLeft") return -1;
    if (key === "ArrowRight") return 1;
    if (key === "ArrowUp") return -7;
    if (key === "ArrowDown") return 7;
    return undefined;
}

function onCellKeydown(entry: CalendarEntry, e: KeyboardEvent) {
    if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && isDeletable(entry)) {
        onEntryContextMenu?.(entry, e);
        return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && isDeletable(entry)) {
        e.preventDefault();
        onDeleteRequest?.(entry);
        return;
    }
    if (!isStartWritable(entry) || entry.startMs === undefined) return;
    const deltaDays = keyToDeltaDays(e.key);
    if (deltaDays === undefined) return;
    e.preventDefault();
    onKeyboardMove(entry, entry.startMs + deltaDays * DAY_MS);
}

/**
 * Double-click opens the entry's source item. Stopped here so it never
 * reaches the outliner item hosting this calendar block, and `preventDefault`
 * keeps the browser from turning the gesture into a text selection.
 */
function onEntryDoubleClick(entry: CalendarEntry, e: MouseEvent) {
    if (!isSourceNavigable(entry)) return;
    e.preventDefault();
    e.stopPropagation();
    onOpenSource?.(entry);
}

let drag = $state.raw<{ key: string; generation: number }>();
const draggingKey = $derived(drag && drag.generation === getQueryGeneration() ? drag.key : undefined);

// Destination tooltip (#4535). Native HTML5 DnD gives no pointer capture, so
// the hovered cell — not a pointer delta — is what the label is derived from.
let dragLabel = $state<string | undefined>(undefined);
let pointerX = $state(0);
let pointerY = $state(0);

function clearDragLabel() {
    dragLabel = undefined;
}

function endDrag() {
    drag = undefined;
    clearDragLabel();
}

/**
 * Leaving a cell drops the label. Moving on to the *next* cell re-derives it
 * from that cell's own `dragover`, which fires immediately afterwards;
 * leaving the grid entirely (the weekday header, the page around it) has no
 * such follow-up, and the chip must not keep promising a destination the
 * release would not write.
 */
function onCellDragLeave() {
    clearDragLabel();
}

function onDragStart(entry: CalendarEntry, e: DragEvent) {
    if (!isStartWritable(entry)) {
        e.preventDefault();
        return;
    }
    drag = { key: entry.key, generation: getQueryGeneration() };
    e.dataTransfer?.setData("text/plain", entry.key);
}

function findEntry(key: string | undefined): CalendarEntry | undefined {
    if (!key) return undefined;
    for (const cell of cells) {
        const hit = cell.entries.find((c) => c.entry.key === key);
        if (hit) return hit.entry;
    }
    return undefined;
}

function onDragOver(cell: MonthCell, e: DragEvent) {
    e.preventDefault();
    // `dataTransfer` payloads are not readable during dragover, so the label
    // can only follow the card the local drag started with.
    const entry = findEntry(draggingKey);
    const newStart = entry ? destinationStartMs(entry, cell) : undefined;
    if (!entry || newStart === undefined) {
        dragLabel = undefined;
        return;
    }
    pointerX = e.clientX;
    pointerY = e.clientY;
    dragLabel = formatDragMoveLabel(entry, newStart, timeZone);
}

function onDrop(cell: MonthCell, e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    const entry = findEntry(draggingKey);
    endDrag();
    if (entry) onDropOnCell(entry, cell);
}
</script>

<div class="month-grid" data-block-dnd-owner="calendar" class:dragging={draggingKey !== undefined} data-testid="calendar-month-grid">
    <div class="weekday-header">
        {#each weekdayHeaders as label (label)}
            <div class="weekday-label">{label}</div>
        {/each}
    </div>
    <div class="cells">
        {#each cells as cell (cell.dayIndex)}
            <div
                role="gridcell"
                tabindex="-1"
                class="month-cell"
                class:is-today={todayUtcMs !== undefined && cell.dateUtcMs === todayUtcMs}
                data-testid={`calendar-month-cell-${cell.dayIndex}`}
                ondragover={(e) => onDragOver(cell, e)}
                ondragleave={onCellDragLeave}
                ondrop={(e) => onDrop(cell, e)}
            >
                <div class="cell-date">{acceptedPresentation?.cellLabels[cell.dayIndex] ?? monthCellDateLabel(cell.dateUtcMs)}</div>
                {#each cell.milestones as m (m.key)}
                    <div
                        role="button"
                        tabindex="0"
                        class="milestone-chip"
                        data-testid={`calendar-entry-milestone-${m.key}`}
                        data-navigable={isSourceNavigable(m) ? "true" : undefined}
                        onkeydown={(e) => onCellKeydown(m, e)}
                        ondblclick={(e) => onEntryDoubleClick(m, e)}
                        oncontextmenu={(e) => onEntryContextMenu?.(m, e)}
                    >
                        <span class="chip-title" data-testid="calendar-entry-title">{monthMilestoneLabel(m.title)}</span>
                        {#if isDeletable(m)}
                            <button
                                type="button"
                                class="delete-button"
                                aria-label={`Delete ${m.title}`}
                                data-testid={`calendar-entry-delete-${m.key}`}
                                onclick={(e) => {
                                    e.stopPropagation();
                                    onDeleteRequest?.(m);
                                }}
                            >×</button>
                        {/if}
                    </div>
                {/each}
                {#each cell.entries as { entry }, order (entry.key)}
                    <div
                        role="button"
                        tabindex="0"
                        class="entry-chip"
                        class:not-writable={!isStartWritable(entry)}
                        draggable={isStartWritable(entry)}
                        data-testid={`calendar-entry-${entry.key}`}
                        data-lane={chipPresentation(entry, cell.dayIndex, order).laneLabel}
                        style={`background: ${chipPresentation(entry, cell.dayIndex, order).background}`}
                        data-navigable={isSourceNavigable(entry) ? "true" : undefined}
                        ondragstart={(e) => onDragStart(entry, e)}
                        ondragend={endDrag}
                        onkeydown={(e) => onCellKeydown(entry, e)}
                        ondblclick={(e) => onEntryDoubleClick(entry, e)}
                        oncontextmenu={(e) => onEntryContextMenu?.(entry, e)}
                    >
                        <span class="chip-title" data-testid="calendar-entry-title">{entry.title}</span>
                        {#if isDeletable(entry)}
                            <button
                                type="button"
                                class="delete-button"
                                aria-label={`Delete ${entry.title}`}
                                data-testid={`calendar-entry-delete-${entry.key}`}
                                onclick={(e) => {
                                    e.stopPropagation();
                                    onDeleteRequest?.(entry);
                                }}
                            >×</button>
                        {/if}
                    </div>
                {/each}
            </div>
        {/each}
    </div>
</div>

{#if dragLabel && draggingKey}
    <CalendarDragTooltip label={dragLabel} clientX={pointerX} clientY={pointerY} />
{/if}

<style>
:global(.dragging), :global(.dragging *) {
    -webkit-user-select: none !important;
    user-select: none !important;
}

.month-grid {
    display: flex;
    flex-direction: column;
    border: 1px solid #e5e7eb;
    border-radius: 4px;
    overflow: clip;
}

.weekday-header {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    position: sticky;
    top: 0;
    z-index: 1;
    background: #fff;
}

.cells {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
}

.weekday-label {
    padding: 4px 6px;
    font-size: 0.7rem;
    font-weight: 600;
    color: #6b7280;
    background: #f9fafb;
    border-bottom: 1px solid #e5e7eb;
}

.month-cell {
    min-height: 88px;
    border-right: 1px solid #f3f4f6;
    border-bottom: 1px solid #f3f4f6;
    padding: 2px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    box-sizing: border-box;
}

.month-cell.is-today {
    background: #eff6ff;
}

.cell-date {
    font-size: 0.7rem;
    color: #6b7280;
}

.entry-chip,
.milestone-chip {
    -webkit-user-select: none;
    user-select: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    background: #2563eb;
    color: white;
    border-radius: 3px;
    padding: 1px 4px;
    font-size: 0.7rem;
    overflow: hidden;
    cursor: grab;
}

.chip-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.entry-chip.not-writable {
    background: #9ca3af;
    cursor: default;
}

.milestone-chip {
    background: transparent;
    color: #b45309;
    cursor: default;
}

.delete-button {
    flex: none;
    border: none;
    background: transparent;
    color: inherit;
    opacity: 0.8;
    cursor: pointer;
    font-size: 0.8rem;
    line-height: 1;
    padding: 0 2px;
    position: relative;
}

.delete-button::before {
    content: "";
    position: absolute;
    inset: -6px;
}

.delete-button:hover {
    opacity: 1;
}
</style>
