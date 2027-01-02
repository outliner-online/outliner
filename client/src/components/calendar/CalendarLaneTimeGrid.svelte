<script lang="ts">
// Grouping lanes for the day/multi-day/week time-grid views (#4348):
// horizontal swimlanes, one `CalendarTimeGrid` band per lane, stacked
// vertically — the arrangement docs/crdt-sql-architecture.md §6.3 calls for
// outside the day view's sub-column layout (deferred; see the component's
// own scope note in the PR).
//
// Rescheduling (time/day) is untouched: each band is a full `CalendarTimeGrid`
// instance, so its existing pointer-based drag/resize keeps working exactly
// as it does when ungrouped. Moving a card *between* lanes is a distinct
// gesture — a small drag handle native-HTML5-drags onto another band, which
// is what makes the "add vs replace" `Ctrl`/`Cmd` legibility work (dragover's
// own `ctrlKey`/`metaKey`), and what keeps this from fighting the reschedule
// drag's `setPointerCapture` for the same pointer gesture.

import type { DayHeader } from "../../services/calendar/calendarDayHeaders";
import type { CalendarEntry } from "../../services/calendar/calendarEntries";
import type { CalendarLane } from "../../services/calendar/calendarGrouping";
import { type CalendarLaneTimeGridBand, layoutCalendarLaneTimeGrid } from "../../services/calendar/calendarTimeGridLayout";
import CalendarTimeGrid from "./CalendarTimeGrid.svelte";


interface Props {
    lanes: CalendarLane[];
    acceptedBands?: CalendarLaneTimeGridBand[];
    rangeStart: number;
    rangeEnd: number;
    workingHoursStartMinutes: number;
    workingHoursEndMinutes: number;
    dayHeaders?: DayHeader[];
    todayUtcMs?: number;
    /** The calendar's own timezone, forwarded to each band's drag tooltip (#4535). */
    timeZone: string;
    getQueryGeneration?: () => number;
    isStartWritable: (entry: CalendarEntry) => boolean;
    isDurationWritable: (entry: CalendarEntry) => boolean;
    isLaneWritable: (entry: CalendarEntry) => boolean;
    onDragMove: (entry: CalendarEntry, newStartMs: number) => void;
    onDragEnd: (entry: CalendarEntry, newStartMs: number) => void;
    onDragCancel: (entry: CalendarEntry, kind: "move" | "resize") => void;
    onResizeMove: (entry: CalendarEntry, newDurationMs: number) => void;
    onResizeEnd: (entry: CalendarEntry, newDurationMs: number) => void;
    onKeyboardMove: (entry: CalendarEntry, newStartMs: number) => void;
    onKeyboardResize: (entry: CalendarEntry, newDurationMs: number) => void;
    onLaneDrop: (entry: CalendarEntry, laneValue: string | undefined, mode: "replace" | "add") => void;
    /** Delete affordance, passed straight through to each lane's grid (#4349). */
    onDeleteRequest?: (entry: CalendarEntry) => void;
    isDeletable?: (entry: CalendarEntry) => boolean;
    /** Source navigation (#4982), passed straight through to each lane's grid. */
    isSourceNavigable?: (entry: CalendarEntry) => boolean;
    onOpenSource?: (entry: CalendarEntry) => void;
    onEntryContextMenu?: (entry: CalendarEntry, event: MouseEvent | KeyboardEvent) => void;
}

let {
    lanes,
    acceptedBands,
    rangeStart,
    rangeEnd,
    workingHoursStartMinutes,
    workingHoursEndMinutes,
    dayHeaders,
    todayUtcMs,
    timeZone,
    getQueryGeneration = () => 0,
    isStartWritable,
    isDurationWritable,
    isLaneWritable,
    onDragMove,
    onDragEnd,
    onDragCancel,
    onResizeMove,
    onResizeEnd,
    onKeyboardMove,
    onKeyboardResize,
    onLaneDrop,
    onDeleteRequest,
    isDeletable = () => false,
    isSourceNavigable = () => false,
    onOpenSource,
    onEntryContextMenu,
}: Props = $props();

const bands = $derived(acceptedBands ?? layoutCalendarLaneTimeGrid(lanes, rangeStart, rangeEnd));

function laneTestId(value: string | undefined): string {
    return value ?? "none";
}

let laneDrag = $state.raw<{ entry: CalendarEntry; generation: number }>();
const dragIsCurrent = $derived(
    laneDrag !== undefined && laneDrag.generation === getQueryGeneration() && isLaneWritable(laneDrag.entry),
);
let hoveredLane = $state<string | undefined>(undefined);
let hoveredMode = $state<"replace" | "add">("replace");

function onHandleDragStart(entry: CalendarEntry, e: DragEvent) {
    if (!isLaneWritable(entry)) {
        e.preventDefault();
        return;
    }
    laneDrag = { entry, generation: getQueryGeneration() };
    e.dataTransfer?.setData("text/plain", entry.key);
}

function endLaneDrag() {
    laneDrag = undefined;
    hoveredLane = undefined;
}

function onBandDragOver(lane: CalendarLane, e: DragEvent) {
    if (!dragIsCurrent) return;
    e.preventDefault();
    hoveredLane = laneTestId(lane.value);
    hoveredMode = e.ctrlKey || e.metaKey ? "add" : "replace";
}

function onBandDragLeave(lane: CalendarLane) {
    if (hoveredLane === laneTestId(lane.value)) hoveredLane = undefined;
}

function onBandDrop(lane: CalendarLane, e: DragEvent) {
    e.preventDefault();
    e.stopPropagation();
    const entry = dragIsCurrent ? laneDrag?.entry : undefined;
    endLaneDrag();
    if (!entry) return;
    const mode = e.ctrlKey || e.metaKey ? "add" : "replace";
    onLaneDrop(entry, lane.value, mode);
}
</script>

<div class="lane-time-grid" data-block-dnd-owner="calendar" data-testid="calendar-lane-time-grid">
    {#if dayHeaders && bands.length > 0}
        <div class="day-header-row" data-testid="calendar-lane-day-header-row">
            <div class="hour-gutter"></div>
            <div class="day-headers-band" style={`grid-template-columns: repeat(${bands[0].layout.dayCount}, 1fr)`}>
                {#each dayHeaders as header (header.dayIndex)}
                    <div
                        class="day-header-cell"
                        class:is-today={header.dateUtcMs === todayUtcMs}
                        class:is-weekend={header.weekday === 0 || header.weekday === 6}
                        data-testid={`calendar-day-header-${header.dayIndex}`}
                        data-date={header.isoDate}
                    >
                        {header.label}
                    </div>
                {/each}
            </div>
        </div>
    {/if}

    {#each bands as { lane, label, layout } (laneTestId(lane.value))}
        <div
            role="group"
            class="lane-band"
            class:lane-drop-target={dragIsCurrent && hoveredLane === laneTestId(lane.value)}
            class:lane-drop-add={dragIsCurrent && hoveredLane === laneTestId(lane.value) && hoveredMode === "add"}
            data-testid={`calendar-lane-${laneTestId(lane.value)}`}
            ondragover={(e) => onBandDragOver(lane, e)}
            ondragleave={() => onBandDragLeave(lane)}
            ondrop={(e) => onBandDrop(lane, e)}
        >
            <div
                role="group"
                class="lane-header"
                data-testid={`calendar-lane-header-${laneTestId(lane.value)}`}
                ondragover={(e) => {
                    e.stopPropagation();
                    onBandDragOver(lane, e);
                }}
                ondrop={(e) => {
                    e.stopPropagation();
                    onBandDrop(lane, e);
                }}
            >
                {label}
                {#if dragIsCurrent && hoveredLane === laneTestId(lane.value)}
                    <span class="lane-drop-hint">{hoveredMode === "add" ? "add" : "move here"}</span>
                {/if}
            </div>
            <CalendarTimeGrid
                {layout}
                {rangeStart}
                {timeZone}
                {getQueryGeneration}
                {workingHoursStartMinutes}
                {workingHoursEndMinutes}
                {isStartWritable}
                {isDurationWritable}
                {onDragMove}
                {onDragEnd}
                {onDragCancel}
                {onResizeMove}
                {onResizeEnd}
                {onKeyboardMove}
                {onKeyboardResize}
                {isDeletable}
                {onDeleteRequest}
                {isSourceNavigable}
                {onOpenSource}
                {onEntryContextMenu}
                isLaneWritable={(entry) => isLaneWritable(entry)}
                onLaneDragStart={onHandleDragStart}
                onLaneDragEnd={endLaneDrag}
            />
        </div>
    {/each}
</div>

<style>
.lane-time-grid {
    display: flex;
    flex-direction: column;
    gap: 8px;
}

.day-header-row {
    position: sticky;
    top: 0;
    z-index: 1;
    background: #fff;
    display: flex;
    border-bottom: 1px solid #e5e7eb;
    margin-bottom: -8px; /* Offset the lane-time-grid gap */
}

.hour-gutter {
    flex: none;
    width: 3.5rem;
}

.day-headers-band {
    display: grid;
    flex: 1;
}

.day-header-cell {
    padding: 6px;
    font-size: 0.75rem;
    font-weight: 600;
    color: #374151;
    text-align: center;
    border-left: 1px solid transparent; /* Align with column borders */
}

.day-header-cell:first-child {
    border-left: none;
}

.day-header-cell.is-weekend {
    color: #9ca3af;
}

.day-header-cell.is-today {
    color: #2563eb;
    font-weight: 700;
}

.lane-band {
    border: 1px solid transparent;
    border-radius: 4px;
}

.lane-band.lane-drop-target {
    border-color: #2563eb;
    background: #eff6ff;
}

.lane-band.lane-drop-target.lane-drop-add {
    border-color: #16a34a;
    background: #f0fdf4;
}

.lane-header {
    font-size: 0.75rem;
    font-weight: 600;
    color: #374151;
    padding: 2px 4px;
}

.lane-drop-hint {
    font-weight: 400;
    color: #6b7280;
    margin-left: 6px;
}
</style>
