import { fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyEventHandler } from "../lib/KeyEventHandler";
import { Project } from "../schema/app-schema";
import { editorOverlayStore as store } from "../stores/EditorOverlayStore.svelte";
import { store as generalStore } from "../stores/store.svelte";
import GlobalTextArea from "./GlobalTextArea.svelte";

describe("GlobalTextArea", () => {
    it("should call syncSelectionFromTextarea on selectionchange event", async () => {
        const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            cb(0);
            return 1;
        });

        render(GlobalTextArea);
        vi.spyOn(store, "syncSelectionFromTextarea");

        const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
        textarea.focus();

        document.dispatchEvent(new Event("selectionchange"));

        expect(store.syncSelectionFromTextarea).toHaveBeenCalled();

        rafSpy.mockRestore();
    });

    beforeEach(() => {
        vi.useFakeTimers();
        store.clearCursorAndSelection();
        store.setIsComposing(false);
    });
    afterEach(() => {
        vi.useRealTimers();
    });
    it("preserves local carets on focus readback but accepts a changed native range", async () => {
        const { container } = render(GlobalTextArea);
        const proxy = container.querySelector("textarea")!;
        const other = document.body.appendChild(document.createElement("input"));
        try {
            store.setCursor({ itemId: "first", offset: 1, isActive: true });
            store.addCursor({ itemId: "second", offset: 1, isActive: true });
            const ids = Object.keys(store.cursors);
            expect(ids).toHaveLength(2);
            proxy.value = "text";
            proxy.setSelectionRange(1, 1);
            document.dispatchEvent(new Event("selectionchange"));
            other.focus();
            await vi.advanceTimersByTimeAsync(100);
            expect(document.activeElement).toBe(other);
            expect(Object.keys(store.cursors)).toEqual(ids);
            proxy.focus();
            document.dispatchEvent(new Event("selectionchange"));
            await vi.advanceTimersByTimeAsync(32);
            expect(Object.keys(store.cursors)).toEqual(ids);
            proxy.setSelectionRange(1, 3);
            document.dispatchEvent(new Event("selectionchange"));
            await vi.advanceTimersByTimeAsync(32);
            expect(Object.values(store.selections)).toMatchObject([{ startOffset: 1, endOffset: 3 }]);
        } finally {
            store.clearCursorAndSelection("local", true);
            other.remove();
        }
    });

    it("does not restore focus if blur relatedTarget is inside component-wrapper", async () => {
        const { container } = render(GlobalTextArea);
        const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
        const focusSpy = vi.spyOn(textarea, "focus");

        const mockRelatedTarget = document.createElement("div");
        mockRelatedTarget.classList.add("component-wrapper");
        document.body.appendChild(mockRelatedTarget); // Need it in DOM

        await fireEvent.blur(textarea, { relatedTarget: mockRelatedTarget });

        // Wait for setTimeout in handleBlur
        vi.advanceTimersByTime(20);

        expect(focusSpy).not.toHaveBeenCalled();

        document.body.removeChild(mockRelatedTarget);
    });

    it("has the correct IME attributes to disable mobile autocorrect/autocapitalize", () => {
        const { container } = render(GlobalTextArea);
        const textarea = container.querySelector("textarea") as HTMLTextAreaElement;

        expect(textarea.getAttribute("autocapitalize")).toBe("off");
        expect(textarea.getAttribute("autocorrect")).toBe("off");
        expect(textarea.getAttribute("autocomplete")).toBe("off");
        expect(textarea.getAttribute("spellcheck")).toBe("false");
        expect(textarea.getAttribute("enterkeyhint")).toBe("enter");
        expect(textarea.getAttribute("inputmode")).toBe("text");
    });

    it("soft-wraps the same native input for its captured Text owner (#6152)", async () => {
        const host = document.createElement("div");
        host.className = "outliner-item";
        host.dataset.itemId = "composition-item";
        host.dataset.textEditable = "true";
        host.innerHTML = '<span class="item-text">prefix </span>';
        document.body.append(host);
        const { container } = render(GlobalTextArea);
        const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
        store.setCursor({ itemId: "composition-item", offset: 7, isActive: true, userId: "local" });
        store.setActiveItem("composition-item");
        textarea.value = "prefix ";
        textarea.setSelectionRange(7, 7);
        textarea.focus();

        await fireEvent.compositionStart(textarea, { data: "" });
        expect(textarea.getAttribute("wrap")).toBe("soft");
        expect(store.compositionOwner?.itemId).toBe("composition-item");
        expect(store.compositionStartOffset).toBe(7);
        textarea.value = "prefix にほん";
        textarea.setSelectionRange(8, 9);
        await fireEvent.compositionUpdate(textarea, { data: "にほん" });
        expect(textarea.getAttribute("wrap")).toBe("soft");
        expect(store.compositionNativeValue).toBe("prefix にほん");
        expect(store.compositionSelection).toMatchObject({ start: 8, end: 9 });
        expect(container.querySelector("textarea")).toBe(textarea);
        expect(document.activeElement).toBe(textarea);

        await fireEvent.compositionEnd(textarea, { data: "日本" });
        expect(store.compositionOwner).toBeUndefined();
        expect(store.compositionNativeValue).toBeUndefined();
        expect(container.querySelector("textarea")).toBe(textarea);
        host.remove();
    });

    it("captures the item mirrored by the native buffer when another local caret becomes active", async () => {
        const host = document.createElement("div");
        host.innerHTML =
            '<div class="outliner-item" data-item-id="native-first" data-text-editable="true"><span class="item-text">prefixsuffix</span></div>'
            + '<div class="outliner-item" data-item-id="active-second" data-text-editable="true"><span class="item-text">prefixtail</span></div>';
        document.body.append(host);
        const { container } = render(GlobalTextArea);
        const input = container.querySelector("textarea") as HTMLTextAreaElement;
        store.setCursor({ itemId: "native-first", offset: 6, isActive: true, userId: "local" });
        store.setActiveItem("native-first");
        input.value = "prefixsuffix";
        input.setSelectionRange(6, 6);
        store.addCursor({ itemId: "active-second", offset: 6, isActive: true, userId: "local" });
        expect(store.getActiveItem()).toBe("active-second");
        input.focus();

        await fireEvent.compositionStart(input, { data: "" });
        expect(store.compositionOwner?.itemId).toBe("native-first");
        expect(store.compositionNativeValue).toBe("prefixsuffix");
        expect(input.value).toBe("prefixsuffix");
        await fireEvent.compositionEnd(input, { data: "" });
        host.remove();
    });

    it.each(["cancel", "blur"])("retires a pending first reading on %s before the second frame", async action => {
        const project = Project.createInstance("Pending native reading");
        const page = project.addPage("Page", "tester");
        const item = page.items.addNode("tester");
        item.updateText("prefixsuffix");
        generalStore.project = project;
        generalStore.currentPage = page;
        const host = document.createElement("div");
        host.className = "outliner-item";
        host.dataset.itemId = item.id;
        host.dataset.textEditable = "true";
        host.innerHTML = '<span class="item-text">prefixsuffix</span>';
        document.body.append(host);
        const { container, unmount } = render(GlobalTextArea);
        try {
            const input = container.querySelector("textarea") as HTMLTextAreaElement;
            store.setCursor({ itemId: item.id, offset: 6, isActive: true, userId: "local" });
            input.value = "prefixsuffix";
            input.setSelectionRange(6, 6);
            input.focus();
            await fireEvent.compositionStart(input, { data: "" });
            expect(store.compositionOwner?.itemId).toBe(item.id);
            await fireEvent.compositionUpdate(input, { data: "あ" });
            input.value = "prefixあsuffix";
            input.setSelectionRange(7, 7);
            await fireEvent.input(input, { inputType: "insertCompositionText", data: "あ", isComposing: true });
            document.dispatchEvent(new Event("selectionchange"));
            vi.advanceTimersToNextFrame();
            expect(store.compositionNativeValue).toBe("prefixsuffix");
            expect(item.text.toString()).toBe("prefixsuffix");
            if (action === "cancel") {
                await fireEvent.compositionEnd(input, { data: "" });
            } else {
                input.blur();
            }
            await vi.advanceTimersByTimeAsync(64);
            expect(store.compositionOwner).toBeUndefined();
            expect(store.compositionNativeValue).toBeUndefined();
            expect(item.text.toString()).toBe("prefixsuffix");
            expect(store.getLocalCursorInstances()[0].offset).toBe(6);
        } finally {
            unmount();
            store.clearCursorAndSelection();
            generalStore.currentPage = undefined;
            generalStore.project = undefined;
            project.ydoc.destroy();
            host.remove();
        }
    });

    it("reconciles the completed native mirror at the primary caret, including a trailing composition input", async () => {
        const project = Project.createInstance("Completed native composition");
        const page = project.addPage("Page", "tester");
        const item = page.items.addNode("tester");
        item.updateText("prefixsuffix");
        generalStore.project = project;
        generalStore.currentPage = page;
        const host = document.createElement("div");
        host.className = "outliner-item";
        host.dataset.itemId = item.id;
        host.dataset.textEditable = "true";
        host.innerHTML = '<span class="item-text">prefixsuffix</span>';
        document.body.append(host);
        const { container, unmount } = render(GlobalTextArea);
        try {
            const input = container.querySelector("textarea") as HTMLTextAreaElement;
            store.setCursor({ itemId: item.id, offset: 6, isActive: true, userId: "local" });
            const primaryId = Object.keys(store.cursors)[0];
            const secondaryId = store.addCursor({ itemId: item.id, offset: 0, isActive: true, userId: "local" });
            input.value = "prefixsuffix";
            input.setSelectionRange(6, 6);
            input.focus();
            await fireEvent.compositionStart(input, { data: "" });
            expect(store.compositionOwner?.cursorId).toBe(primaryId);

            // The native buffer has one insertion, while the real composition
            // handler applies the reading to both carets in the Yjs item.
            input.value = "prefixにほんsuffix";
            input.setSelectionRange(9, 9);
            await fireEvent.compositionUpdate(input, { data: "にほん" });
            expect(item.text.toString()).toBe("にほんprefixにほんsuffix");
            input.value = "prefix日本suffix";
            input.setSelectionRange(8, 8);
            await fireEvent.compositionEnd(input, { data: "日本" });
            expect(item.text.toString()).toBe("日本prefix日本suffix");
            expect(input.value).toBe("日本prefix日本suffix");
            expect([input.selectionStart, input.selectionEnd]).toEqual([10, 10]);

            // Firefox can deliver this final input after compositionend. Even
            // if its native buffer is restored, no second canonical edit occurs.
            input.value = "prefix日本suffix";
            input.setSelectionRange(8, 8);
            await fireEvent.input(input, { inputType: "insertCompositionText", data: "日本", isComposing: false });
            expect(input.value).toBe("日本prefix日本suffix");
            expect([input.selectionStart, input.selectionEnd]).toEqual([10, 10]);
            expect(store.cursors[primaryId].offset).toBe(10);
            expect(store.cursors[secondaryId].offset).toBe(2);
            expect(store.getLocalCursorInstances().map(cursor => cursor.cursorId).sort())
                .toEqual([primaryId, secondaryId].sort());
            expect(item.text.toString()).toBe("日本prefix日本suffix");
        } finally {
            unmount();
            store.clearCursorAndSelection();
            generalStore.currentPage = undefined;
            generalStore.project = undefined;
            project.ydoc.destroy();
            host.remove();
        }
    });

    it("retires a removed composition so the next input session accepts independent keys", async () => {
        const first = render(GlobalTextArea);
        const oldInput = first.container.querySelector("textarea") as HTMLTextAreaElement;
        oldInput.focus();
        await fireEvent.compositionStart(oldInput, { data: "" });
        oldInput.value = "にほん";
        await fireEvent.compositionUpdate(oldInput, { data: "にほん" });
        expect(store.isComposing).toBe(true);
        first.unmount();
        expect(store.isComposing).toBe(false);
        expect(store.compositionOwner).toBeUndefined();

        const next = render(GlobalTextArea);
        const input = next.container.querySelector("textarea") as HTMLTextAreaElement;
        input.focus();
        const cursorRead = vi.spyOn(store, "getLocalCursorInstances");
        await fireEvent.keyDown(input, { key: "a" });
        expect(cursorRead).toHaveBeenCalled();
        cursorRead.mockRestore();
        await fireEvent.compositionStart(input, { data: "" });
        expect(KeyEventHandler.lastCompositionLength).toBe(0);
        await fireEvent.compositionEnd(input, { data: "" });
    });

    it("suppresses reading back the post-commit selectionchange after compositionend (#5501)", async () => {
        const { container } = render(GlobalTextArea);
        const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
        const syncSpy = vi.spyOn(store, "syncSelectionFromTextarea");
        textarea.focus();

        await fireEvent.compositionStart(textarea, { data: "" });
        await fireEvent.compositionEnd(textarea, { data: "" });
        expect(store.isComposing).toBe(false);
        expect(store.suppressSelectionResync).toBe(true);

        document.dispatchEvent(new Event("selectionchange"));
        vi.runOnlyPendingTimers();
        expect(syncSpy).not.toHaveBeenCalled();
        expect(store.suppressSelectionResync).toBe(false);
        syncSpy.mockRestore();
    });
});
