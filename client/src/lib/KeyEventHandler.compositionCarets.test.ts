import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Item, Project } from "../schema/app-schema";
import { editorOverlayStore as overlay } from "../stores/EditorOverlayStore.svelte";
import { store as general } from "../stores/store.svelte";
import { KeyEventHandler } from "./KeyEventHandler";

describe("composition at multiple local carets in one real Yjs item", () => {
    let project: Project;
    let item: Item;

    beforeEach(() => {
        vi.useFakeTimers();
        overlay.clearCursorAndSelection();
        overlay.setTextareaRef(null);
        project = Project.createInstance("Composition caret regression");
        const page = project.addPage("Page", "tester");
        item = page.items.addNode("tester");
        item.updateText("prefixsuffix");
        general.project = project;
        general.currentPage = page;
    });

    afterEach(() => {
        overlay.setIsComposing(false);
        overlay.clearCursorAndSelection();
        general.currentPage = undefined;
        general.project = undefined;
        project.ydoc.destroy();
        vi.clearAllTimers();
        vi.useRealTimers();
    });

    const assertOffsets = (expected: number[]) => {
        expect(overlay.getLocalCursorInstances().map(cursor => cursor.offset).sort((a, b) => a - b)).toEqual(expected);
        expect(Object.values(overlay.cursors).map(cursor => cursor.offset).sort((a, b) => a - b)).toEqual(expected);
    };

    for (const order of [[6, 0], [0, 6]]) {
        for (const confirm of [true, false]) {
            it(`${confirm ? "confirms" : "cancels"} growth and shrink with cursor order ${order.join(",")}`, () => {
                overlay.setCursor({ itemId: item.id, offset: order[0], isActive: true, userId: "local" });
                overlay.addCursor({ itemId: item.id, offset: order[1], isActive: true, userId: "local" });
                overlay.setIsComposing(true);
                KeyEventHandler.handleCompositionStart(new CompositionEvent("compositionstart", { data: "" }));
                for (const reading of ["に", "にほんご", "にほ"]) {
                    KeyEventHandler.handleCompositionUpdate(
                        new CompositionEvent("compositionupdate", { data: reading }),
                    );
                    expect(item.text.toString()).toBe(`${reading}prefix${reading}suffix`);
                    assertOffsets([reading.length, 6 + reading.length * 2]);
                }
                KeyEventHandler.handleCompositionEnd(
                    new CompositionEvent("compositionend", { data: confirm ? "日本" : "" }),
                );
                expect(item.text.toString()).toBe(confirm ? "日本prefix日本suffix" : "prefixsuffix");
                assertOffsets(confirm ? [2, 10] : [0, 6]);
            });
        }
    }
});
