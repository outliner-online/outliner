# Layout boundary Delete: native diagnosis and correction

This records the native checks for [#6086](https://github.com/outliner-online/outliner/issues/6086).
The application used the ordinary Chromium `core-8` project, its real Firebase/Yjs
services, and the immutable runtime image
`ghcr.io/outliner-online/outliner@sha256:1bf90e57c24f78759ea9532c8f92fae78a66435e1565a231c8fd8c495ad23606`.

## First observed divergence

The original regression focused the hidden textarea, called the store's
`setCursor(Alpha, 5)`, and waited for its first cursor offset. Read-only diagnostic
wrappers called each original method with its original `this` and arguments.
Snapshots were capped at 120 and recorded native events, input state, authoritative
cursors, cursor instances, and root IDs. No events or application state were
synthesized. The run allowed at most eight repetitions with zero retries and
stopped on the first failure.

The first repetition established this sequence:

| Boundary                                    | Native textarea               | Authoritative and instance cursor | Roots            |
| ------------------------------------------- | ----------------------------- | --------------------------------- | ---------------- |
| Immediately after `setCursor`, 5113.6 ms    | Focused, empty, selection 0/0 | Alpha at 5                        | Alpha, Layout, Z |
| Native selection readback begins, 5129.7 ms | Focused, empty, selection 0/0 | Alpha at 5                        | Alpha, Layout, Z |
| Readback calls `setCursor`, 5131.1 ms       | Focused, empty, selection 0/0 | Alpha at 0                        | Alpha, Layout, Z |

The intervening `selectionchange` was a trusted native event whose target was an
`INPUT`, while the global textarea remained focused. The original offset check
then failed before Delete was dispatched. This reproduces the cursor-readiness
divergence described in the issue; it does not claim to replay the historical
attempt that dispatched Delete and retained the Layout.

## Real click exposed the mirror ordering defect

Replacing the store-only setup with a real click exposed a separate concrete
step in the same input-state problem. `startEditing` wrote `Alpha` and its native
selection before clearing the previous cursor/selection. `placeLocalCaret` then
cleared the selection while no item owned the caret, causing the existing stale
mirror guard to empty the newly written textarea.

The native click trace observed `Alpha` at selection 5/5 immediately before
`clearSelectionForUser`, then an empty value at 0/0 immediately after that call
(4919.3 to 4919.7 ms). `placeLocalCaret` subsequently produced Alpha at offset 5 in
both cursor representations, while the input stayed empty. A later trusted native
selection event read back offset 0. The strict input-value check failed before
End or Delete was dispatched.

The correction writes the clicked item's mirror and native selection **after**
cursor/selection teardown and caret placement. The global selection-clearing
policy remains responsible for discarding stale or unowned mirrors. Alt+Click
cursor preservation and selection clearing retain their existing paths.

## Regression and negative control

The regression waits for the actual two Layout cells and their column spans,
clicks Alpha, checks focused native text, and presses End. Immediately before the
real Delete, it requires the intended active item, exactly one current cursor and
one matching instance at offset 5, and no selection. It then checks exact root
IDs and order, both original placement types and spans, both surrounding text
values, and the preserved caret.

| Native check                                                                 | Result                                                                                       |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| All three cases in the existing spec through `scripts/test.sh`, zero retries | 3 passed, 19.0 seconds                                                                       |
| Temporary negative control omitting only the Layout case's Delete key        | Failed at the exact root-ID assertion in 5.9 seconds; actual roots remained Alpha, Layout, Z |
| Ordinary full `npm run github:test:e2e -- --project=core-8`                  | Exit 0: 138 passed and 1 flaky, 139 collected, 5.6 minutes                                   |

The negative control retained every readiness and final assertion and was removed
immediately after its run. Diagnostic wrappers and controls are not part of the
committed test or application. Existing textarea mirror and visual-node caret unit
contracts also pass (5 and 9 cases respectively), including protection against
rewriting stale text during selection clearing.

The ordinary run's only flaky case was the existing demo-page rename check. Its
first rename and second URL assertion succeeded, but after typing `!` the page
lookup showed `Page not found` for the correct new title. It passed the existing
first retry; no retry settings were added or changed. All Layout cases and the
existing Alt+Click identity, Shift+Arrow, Gboard mirror, and mobile caret checks
passed on their first attempts. This result does not claim the demo lookup is
reliable. A subsequent focused run of the same demo case passed once on the
original component (15.4 seconds) and once with the correction (17.0 seconds),
both with zero retries. That comparison found no deterministic regression; it
does not establish the cause of the intermittent route lookup failure.

After the shared component change, the ordinary Chromium basic regression passed
all 48 cases in 1.6 minutes. The ordinary Firefox selection-basic runner passed
all 19 cases in 1.2 minutes and verified their execution in Firefox 159.0. Neither
run had skipped or flaky cases. The client production build and both required
TypeScript checks (`client/e2e/tsconfig.json` and `client/tsconfig.json`) passed.
