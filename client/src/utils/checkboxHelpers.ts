import { applyCheckboxChanges, checkboxChanges } from "$shared/checkboxRollup";
import type { Item } from "../schema/app-schema";

/**
 * Origin carried by the transactions that write rolled-up parent state. The tree
 * observer in `GeneralStore` skips transactions with this origin, so a roll-up
 * never triggers another roll-up pass.
 */
export const CHECKBOX_ROLLUP_ORIGIN = "checkbox-rollup";

/**
 * Recomputes `parentItem`'s checkbox state from its children and walks up the
 * ancestor chain. The whole walk runs inside a single Yjs transaction, so a
 * multi-level roll-up broadcasts one update and costs one undo step.
 */
export function updateParentCheckboxStatus(parentItem: Item) {
    if (!parentItem) return;

    parentItem.ydoc.transact(() => applyCheckboxChanges(checkboxChanges(parentItem)), CHECKBOX_ROLLUP_ORIGIN);
}
