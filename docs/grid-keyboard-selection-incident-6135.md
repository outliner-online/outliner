# Chromium Grid range selection (#6135)

## Original execution

[Main run 48911113695, attempt 1, Chromium tables-1 job 150427338545](https://github.com/outliner-online/outliner/actions/runs/48911113695/job/150427338545) checked out `7d6fb041419ac2085bd7b80efd4c606e6a2e0da6`. Setup, build and startup passed. In `grd-grid-bulk-clear-commands-b589b9f9.spec.ts`, “Delete clears a cell/range selection's writable contents instead of removing the records” failed on the first execution and both retries. The logical active-cell check passed. The selection stayed at one cell instead of two, so the test never pressed Delete.

[Artifact 16589675248](https://github.com/outliner-online/outliner/actions/runs/48911113695/artifacts/16589675248) contained three error contexts. Each showed both title buttons, Alpha active and no remaining title editor **after** the ten-second selection wait. There was no event trace proving when the editor closed, which element held focus immediately before the shortcut, or whether ArrowDown reached the Grid. These snapshots cannot establish the historical cause or implicate the dependency update.

## Reproduction and correction

In an isolated Chromium 159 / Playwright 1.65.2 run on `0a4b444d68e3cb92d2930ba1248a0a96a0554c53`, the original spec and `TableGrid.svelte` matched the hosted revision byte for byte before instrumentation. A temporary observer recorded document keydown capture, focus transitions and keydown bubbling at the Grid table. It did not refocus elements or dispatch events. The first two original sequences restored button focus before the chord and passed. The third reproduced the one-cell timeout with zero retries:

| Browser time (ms) | Observation                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| 10427.4           | Escape targeted the focused first title textarea and reached the Grid.                                    |
| 10437.8           | The editor was gone; the first title was logically active and selected. Shift targeted the document body. |
| 10438.8           | Trusted Shift+ArrowDown targeted the body. No ArrowDown reached the Grid.                                 |
| 10441.8           | The original title button received focus after the chord. The selection did not extend.                   |

`exitCellEdit` updates the logical selection immediately, then defers navigation focus with `requestAnimationFrame`. The fixture now uses `selectAndFocusCell` to observe the focused editor, send real Escape, wait for editor removal and verify that the original button has focus and the cell is active. A passive observation of trusted keydowns on the Grid records the focused target and column for the real Shift and ArrowDown keys. The application and CI timing policy are unchanged.

The blank preset's query has no ordering clause. After the checked value reaches Yjs, the test captures the displayed record order, verifies both title values and identities, and compares the exact selected record/column pairs before Delete. Afterwards it checks the rendered cells and the same table's Yjs records by ID. Required text must be `""`, not `null`, and neither unselected checkbox may change.

## Independent oracle controls

Use separate fresh projects and the ordinary keyboard sequence in each case. The following temporary UI-only controls are deliberately excluded from the passing suite:

- **One title:** after the real chord, press Escape to collapse the range. Confirm that just the second original title remains selected and that both original records are unchanged. The exact selection check must fail before Delete.
- **Other value:** after the real Delete, verify both empty titles, original IDs and untouched checkboxes. Uncheck the seeded checkbox and press Delete on it, confirming that only its value changed from true to null. The checkbox preservation check must fail.
- **Identity:** starting from the same verified positive result, use the row action to remove the record without the seeded checkbox, then add a blank record. Confirm two rows, two empty titles, the original true checkbox and the same other checkbox value. The exact record ID check must fail.

The local controls establish the observable fixture boundary and the oracle's sensitivity. Hosted acceptance additionally requires the corrected checkout SHA, run, attempt, `tables-1` job and named scenario result.
