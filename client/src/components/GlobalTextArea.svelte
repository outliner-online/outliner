<script lang="ts">
import { getLogger } from "../lib/logger";
const logger = getLogger("GlobalTextArea");

import {
    onDestroy,
    onMount,
    tick,
} from "svelte";
import { KeyEventHandler } from "../lib/KeyEventHandler";
import { editorOverlayStore as store } from "../stores/EditorOverlayStore.svelte";
import { store as generalStore } from "../stores/store.svelte";
import { aliasPickerStore } from "../stores/AliasPickerStore.svelte";
import { commandPaletteStore } from "../stores/CommandPaletteStore.svelte";
import { keepsEditorFocus } from "../lib/editorFocus";
import { diagramComposition } from "../services/diagram/diagramComposition.svelte";
import { alignTextSurface, layoutCompositionTextarea, preserveCompositionTextareaStyle } from "../lib/compositionTextareaLayout";
import { escapeId } from "../utils/domUtils";

let textareaRef: HTMLTextAreaElement;
let compositionMeasureRef: HTMLDivElement;
let outlineCompositionSession = false;
let completedTextCompositionCursorId: string | undefined;
let compositionEpoch = 0;
let pendingReading: CompositionEvent | undefined;
let compositionLayoutScheduled = false;
let compositionResizeObserver: ResizeObserver | undefined;
let observedCompositionElement: HTMLElement | undefined;
let restoreCompositionTextStyle: (() => void) | undefined;

function clearCompositionPresentation() {
    completedTextCompositionCursorId = undefined;
    pendingReading = undefined;
    compositionEpoch++;
    compositionLayoutScheduled = false;
    compositionResizeObserver?.disconnect();
    observedCompositionElement = undefined;
    store.clearCompositionPresentation();
    restoreCompositionTextStyle?.();
    restoreCompositionTextStyle = undefined;
    if (textareaRef) {
        textareaRef.classList.remove("ime-input");
        textareaRef.style.opacity = "0";
        textareaRef.style.width = "1px";
        textareaRef.style.height = "1px";
    }
}

function releaseIdleSurface(keepPosition = false) {
    if (!textareaRef?.hasAttribute("data-idle-text")) return;
    textareaRef.removeAttribute("data-idle-text");
    restoreCompositionTextStyle?.();
    restoreCompositionTextStyle = undefined;
    textareaRef.style.width = textareaRef.style.height = "1px";
    if (keepPosition) return;
    textareaRef.style.removeProperty("left");
    textareaRef.style.removeProperty("top");
}

function prepareIdleSurface() {
    if (store.isComposing || !textareaRef) return;
    const id = document.activeElement === textareaRef && store.idleTextItem();
    const host = id && document.querySelector<HTMLElement>(
        `.outliner-item[data-item-id="${escapeId(id)}"][data-text-editable="true"] .item-text`,
    );
    if (!host || !host.getBoundingClientRect().width) return releaseIdleSurface();
    restoreCompositionTextStyle ??= preserveCompositionTextareaStyle(textareaRef);
    textareaRef.setAttribute("data-idle-text", "");
    alignTextSurface(textareaRef, host);
}

function updateOutlineCompositionLayout() {
    if (!store.isComposing) {
        prepareIdleSurface();
        return;
    }
    const owner = store.compositionOwner;
    if (pendingReading || !outlineCompositionSession || !store.isComposing || !owner || !compositionMeasureRef) return;
    const textElement = document.querySelector(
        `.outliner-item[data-item-id="${escapeId(owner.itemId)}"] .item-text`,
    ) as HTMLElement | null;
    if (!textElement?.isConnected || !store.cursors[owner.cursorId]) {
        // Losing the captured host retires its presentation; it does not turn a
        // Text composition into the unrelated Diagram input bridge.
        clearCompositionPresentation();
        return;
    }
    if (observedCompositionElement !== textElement) {
        compositionResizeObserver?.disconnect();
        observedCompositionElement = textElement;
        compositionResizeObserver?.observe(textElement);
    }
    return layoutCompositionTextarea(
        textareaRef, textElement, compositionMeasureRef,
        store.compositionStartOffset, store.compositionLength,
    );
}

async function scheduleCompositionLayout() {
    if (pendingReading || !outlineCompositionSession || !store.isComposing || compositionLayoutScheduled) return;
    compositionLayoutScheduled = true;
    const epoch = compositionEpoch;
    await tick();
    if (epoch !== compositionEpoch) return;
    if (pendingReading) {
        compositionLayoutScheduled = false;
        return;
    }
    // compositionupdate may precede the browser writing its new native value.
    store.observeNativeComposition();
    await tick();
    if (epoch !== compositionEpoch) return;
    compositionLayoutScheduled = false;
    updateOutlineCompositionLayout();
}

let measureCanvas: HTMLCanvasElement | null = null;
let measureCtx: CanvasRenderingContext2D | null = null;

// Note: Removed reactive effect on activeItemId to avoid potential
// update-depth loops during E2E when alias picker and focus logic interact.
// Focus management is handled in onMount and OutlinerItem.startEditing().



let selectionSyncRafId: number | null = null;

// Refocusing the proxy can emit selectionchange without a native edit.
// Reading that single range back would replace the retained local caret set.
let focusSelection: { start: number; end: number; direction: string } | undefined;

function handleFocus() {
    focusSelection = store.getLocalCursorInstances().length ? {
        start: textareaRef.selectionStart,
        end: textareaRef.selectionEnd,
        direction: textareaRef.selectionDirection,
    } : undefined;
    prepareIdleSurface();
}

function handleSelectionChange() {
    if (typeof document === 'undefined') return;
    if (document.activeElement !== textareaRef) return;
    if (store.isComposing) {
        // selectionchange also publishes the mirror used by OutlinerItem. Keep
        // it in step with the pending edit and its preedit mask.
        if (pendingReading) return;
        store.observeNativeComposition();
        void scheduleCompositionLayout();
        return;
    }
    if (aliasPickerStore.isVisible) return;
    if (commandPaletteStore.isVisible) return;
    if (store.suppressSelectionResync) return;
    const initial = focusSelection;
    if (initial && initial.start === textareaRef.selectionStart && initial.end === textareaRef.selectionEnd
        && initial.direction === textareaRef.selectionDirection) return;
    focusSelection = undefined;

    if (selectionSyncRafId !== null) {
        cancelAnimationFrame(selectionSyncRafId);
    }
    selectionSyncRafId = requestAnimationFrame(() => {
        selectionSyncRafId = null;
        if (document.activeElement === textareaRef && document.hasFocus()) store.syncSelectionFromTextarea();
    });
}

// Register global textarea to the store
onMount(() => {
    document.addEventListener("selectionchange", handleSelectionChange);
    store.setCompositionLayoutUpdater(updateOutlineCompositionLayout);
    if (typeof ResizeObserver !== "undefined") {
        compositionResizeObserver = new ResizeObserver(() => {
            store.invalidateCompositionGeometry();
            void scheduleCompositionLayout();
        });
    }
    // The non-Text input bridge retains its existing single-row measurement.
    // Initialize measurement canvas on client only
    // Since the Canvas API may not be supported in Node.js test environments,
    // check for existence before initialization.
    if (typeof document !== 'undefined' && typeof HTMLCanvasElement !== 'undefined') {
        try {
            measureCanvas = document.createElement("canvas");
            // In test environments, getContext may not be implemented, so handle with try-catch
            measureCtx = measureCanvas.getContext ? measureCanvas.getContext("2d") : null;
            if (!measureCtx) {
                logger.warn('GlobalTextArea: Canvas 2D context not available, text measurement may be affected');
            }
        } catch (error) {
            // Canvas API might not be available in test environments or specific browsers
            logger.warn('GlobalTextArea: Canvas API not available, text measurement may be affected:', error);
            measureCtx = null;
        }
    } else {
        logger.warn('GlobalTextArea: Canvas API not available in this environment, text measurement may be affected');
    }

    store.setTextareaRef(textareaRef);
    // Keep a reference in generalStore as well (used as a fallback for the command palette)
    try { generalStore.textareaRef = textareaRef; } catch (_e) { /* ignore */ }
    if (typeof window !== "undefined" && window.DEBUG_MODE) logger.debug("GlobalTextArea: Textarea reference set in store");

    // Expose KeyEventHandler globally (for testing)
    if (typeof window !== "undefined" && import.meta.env.MODE !== "production") {
        window.KeyEventHandler = KeyEventHandler;
    }


});

onDestroy(() => {
    // Tearing down the editing session invalidates a pending Diagram composition (#5311).
    diagramComposition.cancel("unavailable");
    // Removal can end native focus without compositionend. Retain the text
    // already applied to the model, but never leave a later input session locked.
    store.setIsComposing(false);
    clearCompositionPresentation();
    store.setCompositionLayoutUpdater(undefined);
    if (selectionSyncRafId !== null) cancelAnimationFrame(selectionSyncRafId);
    if (typeof document !== "undefined") {
        document.removeEventListener("selectionchange", handleSelectionChange);
    }
    store.setTextareaRef(null);
    try { generalStore.textareaRef = null; } catch (_e) { /* ignore */ }
});

// Offset in the mirrored value where the current composition starts.
let compositionStartOffset = 0;

/**
 * Scroll the non-wrapping proxy so the composition start sits at its left edge.
 *
 * The proxy mirrors the whole item but is only as wide as the composition, so the browser
 * scrolls it to keep the caret visible. EditorOverlay places the proxy's left edge at the
 * displayed composition start, and the native IME anchors its candidate window to the
 * composition inside the proxy, so that text must start exactly at the edge (#5501).
 */
function alignCompositionStart() {
    if (!textareaRef || !measureCtx) return;
    const style = getComputedStyle(textareaRef);
    measureCtx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    textareaRef.scrollLeft = measureCtx.measureText(textareaRef.value.slice(0, compositionStartOffset)).width;
}

function updateCompositionWidth(text: string) {
    if (!textareaRef || !measureCtx) {
        // Fallback: Set fixed width if measureCtx is unavailable
        if (textareaRef) {
            textareaRef.style.width = `${(text.length * 10) + 4}px`; // Approximate width based on text length
        }
        return;
    }
    const style = getComputedStyle(textareaRef);
    measureCtx.font = `${style.fontSize} ${style.fontFamily}`;
    const metrics = measureCtx.measureText(text);
    // Room for the caret after the composition is padding-right, not extra width: the proxy
    // can then scroll the whole mirrored prefix out of view (see alignCompositionStart).
    textareaRef.style.width = `${metrics.width}px`;
}

function handleCompositionStart(event: CompositionEvent) {
    completedTextCompositionCursorId = undefined;
    pendingReading = undefined;
    compositionEpoch++;
    compositionLayoutScheduled = false;
    const localCursors = store.getLocalCursorInstances();
    const hasDiagramParticipant = localCursors.some(cursor => cursor.isOnDiagramOccurrence());
    const activeTextTarget = localCursors.some(cursor => cursor.itemId === store.getActiveItem());
    store.setIsComposing(true);
    outlineCompositionSession = !hasDiagramParticipant && (!!store.compositionOwner || activeTextTarget);
    if (textareaRef) {
        if (!outlineCompositionSession) releaseIdleSurface();
        textareaRef.removeAttribute("data-idle-text");
        if (outlineCompositionSession) restoreCompositionTextStyle ??= preserveCompositionTextareaStyle(textareaRef);
        textareaRef.classList.add("ime-input");
        textareaRef.style.opacity = "1";
        // Non-Text editors retain their existing input bridge. An unavailable
        // captured Text host never falls back into this unrelated path.
        if (!outlineCompositionSession) {
            const activeId = store.getActiveItem();
            const itemEl = activeId
                ? document.querySelector(`[data-item-id="${escapeId(activeId)}"] .item-text`)
                : undefined;
            if (itemEl) {
                const style = getComputedStyle(itemEl);
                textareaRef.style.fontFamily = style.fontFamily;
                textareaRef.style.fontSize = style.fontSize;
                textareaRef.style.fontWeight = style.fontWeight;
                textareaRef.style.lineHeight = style.lineHeight;
                textareaRef.style.height = style.lineHeight;
            }
        }
    }
    compositionStartOffset = textareaRef?.selectionStart ?? 0;
    if (!outlineCompositionSession) updateCompositionWidth(event.data || "");
    KeyEventHandler.handleCompositionStart(event);
}

// Delegate keydown event to KeyEventHandler
function handleKeyDown(event: KeyboardEvent) {
    if (typeof window !== "undefined" && window.DEBUG_MODE) {
        logger.debug("GlobalTextArea.handleKeyDown called with key:", event.key);
        logger.debug("GlobalTextArea.handleKeyDown: event.target:", (event.target as Element | null)?.tagName);
        logger.debug("GlobalTextArea.handleKeyDown: textareaRef:", textareaRef?.tagName);
        logger.debug("GlobalTextArea.handleKeyDown: activeElement:", document.activeElement?.tagName);
    }


    KeyEventHandler.handleKeyDown(event);

}

// Delegate input event to KeyEventHandler
function handleInput(event: Event) {
    if (typeof window !== "undefined" && window.DEBUG_MODE) {
        logger.debug("GlobalTextArea.handleInput called with event.type:", event.type);
        logger.debug("GlobalTextArea.handleInput: event.target:", (event.target as Element | null)?.tagName);
        logger.debug("GlobalTextArea.handleInput: textareaRef:", textareaRef?.tagName);
        logger.debug("GlobalTextArea.handleInput: activeElement:", document.activeElement?.tagName);
    }


    KeyEventHandler.handleInput(event);
    if (pendingReading) return;
    if (store.isComposing) {
        if (outlineCompositionSession) {
            store.observeNativeComposition();
            void scheduleCompositionLayout();
        } else {
            alignCompositionStart();
        }
    } else if ((event as InputEvent).inputType.startsWith("insertComposition")) {
        // Firefox can report the final composition input after compositionend.
        // Reconcile its native mirror without reapplying any canonical edit.
        if (completedTextCompositionCursorId) store.syncTextareaToActiveItem(completedTextCompositionCursorId);
    } else {
        completedTextCompositionCursorId = undefined;
    }
}
function handleBeforeInput(event: Event) {
    KeyEventHandler.handleBeforeInput(event);
}


// Delegate CompositionEnd event to KeyEventHandler
function handleCompositionEnd(event: CompositionEvent) {
    const completedOwner = store.compositionOwner;
    KeyEventHandler.handleCompositionEnd(event);
    store.setIsComposing(false);
    if (textareaRef) {
        // Preserve every logical local caret when the browser reports its final
        // single native selection after confirmation or cancellation.
        store.applyTextareaSelectionRange(textareaRef, textareaRef.selectionStart, textareaRef.selectionEnd);
    }
    clearCompositionPresentation();
    outlineCompositionSession = false;
    completedTextCompositionCursorId = completedOwner?.cursorId;
    // A native composition edits one insertion point, whereas several local
    // carets can have changed the same canonical item. Prepare that full value
    // and the original primary caret for the next independent composition.
    if (completedTextCompositionCursorId) {
        store.syncTextareaToActiveItem(completedTextCompositionCursorId);
        prepareIdleSurface();
    }
}

// Delegate CompositionUpdate event to KeyEventHandler
function handleCompositionUpdate(event: CompositionEvent) {
    if (!outlineCompositionSession) updateCompositionWidth(event.data || "");
    // A zero-delay task can start the synchronous Yjs redraw before the browser
    // renders the new selection. Leave one rendering opportunity for the native
    // caret to reach the IME. New readings, completion and blur retire this event.
    pendingReading = undefined;
    if (outlineCompositionSession && store.compositionOwner && !store.compositionLength && event.data.length === 1
        && store.getLocalCursorInstances().length === 1 && textareaRef.selectionStart === textareaRef.selectionEnd) {
        pendingReading = event;
        requestAnimationFrame(() => {
            if (pendingReading !== event) return;
            requestAnimationFrame(() => {
                if (pendingReading !== event) return;
                pendingReading = undefined;
                applyReading(event);
            });
        });
        return;
    }
    applyReading(event);
}

function applyReading(event: CompositionEvent) {
    KeyEventHandler.handleCompositionUpdate(event);
    if (outlineCompositionSession) {
        store.observeNativeComposition();
        void scheduleCompositionLayout();
    } else {
        alignCompositionStart();
    }
}

// Delegate copy event to KeyEventHandler
function handleCopy(event: ClipboardEvent) {
    KeyEventHandler.handleCopy(event);
}

// Delegate cut event to KeyEventHandler
function handleCut(event: ClipboardEvent) {
    KeyEventHandler.handleCut(event);
}

/**
 * Async handler to delegate paste events to KeyEventHandler.
 * `KeyEventHandler.handlePaste` returns a Promise, so we `await` it
 * to catch permission denials or read errors, and dispatch `clipboard-permission-denied`
 * or `clipboard-read-error` so the paste is not performed for the user.
 */
async function handlePaste(event: ClipboardEvent) {
    await KeyEventHandler.handlePaste(event);
}

// Add processing for focus loss
function handleBlur(event: FocusEvent) {
    if (selectionSyncRafId !== null) {
        cancelAnimationFrame(selectionSyncRafId);
        selectionSyncRafId = null;
    }
    // A tap can focus the row briefly before returning to the proxy. The
    // browser scrolls to the proxy's existing coordinates before firing focus.
    const row = event.relatedTarget instanceof Element ? event.relatedTarget.closest(".outliner-item") : undefined;
    releaseIdleSurface(!!row && row.getAttribute("data-item-id") === store.idleTextItem());
    if (outlineCompositionSession) clearCompositionPresentation();
    const activeItemId = store.getActiveItem();
    // Do not restore focus while alias picker is visible
    if (aliasPickerStore.isVisible) {
        return;
    }

    // Check where the focus is moving
    const relatedTarget = event.relatedTarget as HTMLElement | null;
    if (relatedTarget && !keepsEditorFocus(relatedTarget)) {
        const tagName = relatedTarget.tagName.toLowerCase();
        // Do not steal focus if moving to an input/button or search-related containers
        if (
            tagName === "input" ||
            tagName === "textarea" ||
            tagName === "select" ||
            tagName === "button" ||
            relatedTarget.closest(".page-search-box") ||
            relatedTarget.closest("[data-testid='search-panel']") ||
            relatedTarget.closest(".component-wrapper")
        ) {
            return;
        }
    }

    if (activeItemId) {
        // Multiple attempts to ensure focus is set
        setTimeout(() => {
            if (textareaRef && !aliasPickerStore.isVisible) {
                // Double check current active element is not an interactive input/button
                const activeEl = document.activeElement;
                if (activeEl && !keepsEditorFocus(activeEl)) {
                    const activeTag = activeEl.tagName.toLowerCase();
                    if (
                        activeTag === "input" ||
                        activeTag === "textarea" ||
                        activeTag === "select" ||
                        activeTag === "button" ||
                        activeEl.closest(".page-search-box") ||
                        activeEl.closest("[data-testid='search-panel']") ||
                        activeEl.closest(".component-wrapper")
                    ) {
                        return;
                    }
                }

                // Do not steal focus if the user has a non-collapsed selection outside the editor text
                const sel = window.getSelection();
                if (sel && !sel.isCollapsed) {
                    const anchorNode = sel.anchorNode;
                    if (anchorNode && anchorNode.nodeType === Node.ELEMENT_NODE && !(anchorNode as Element).closest(".item-text")) {
                        return;
                    }
                    if (anchorNode && anchorNode.nodeType === Node.TEXT_NODE && anchorNode.parentElement && !anchorNode.parentElement.closest(".item-text")) {
                        return;
                    }
                }

                textareaRef.focus();

                // Debug information
                if (typeof window !== "undefined" && window.DEBUG_MODE) {
                    if (typeof window !== "undefined" && window.DEBUG_MODE) logger.debug(
                        `GlobalTextArea: focus restored after blur. Active element is textarea: ${
                            document.activeElement === textareaRef
                        }`,
                    );
                }
            }
        }, 10);
    }
}
</script>

<!-- The persistent native input shares the captured Text item's full wrapping
     region during composition. Other editor bridges keep their existing layout. -->
<textarea
    bind:this={textareaRef}
    class="global-textarea"
    class:wrapped-ime={!!store.compositionOwner}
    wrap={store.compositionOwner ? "soft" : "off"}
    aria-label="Edit item text"
    role={commandPaletteStore.isVisible ? "combobox" : undefined}
    aria-expanded={commandPaletteStore.isVisible ? "true" : undefined}
    aria-controls={commandPaletteStore.isVisible ? "slash-command-listbox" : "outliner-tree"}
    aria-activedescendant={commandPaletteStore.isVisible
        ? (commandPaletteStore.visible[commandPaletteStore.selectedIndex]?.type ? `command-item-${commandPaletteStore.visible[commandPaletteStore.selectedIndex]?.type}` : undefined)
        : (store.getActiveItem() ?? undefined)}
    autocapitalize="off"
    autocomplete="off"
    {...{ autocorrect: "off" }}
    spellcheck="false"
    enterkeyhint="enter"
    inputmode="text"
    onkeydown={handleKeyDown}
    onbeforeinput={handleBeforeInput}
    oninput={handleInput}
    oncompositionstart={handleCompositionStart}
    oncompositionupdate={handleCompositionUpdate}
    oncompositionend={handleCompositionEnd}
    onselect={handleSelectionChange}
    oncopy={handleCopy}
    oncut={handleCut}
    onpaste={async event => {
        try {
            await handlePaste(event);
        } catch (error) {
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("clipboard-read-error"));
            }
            if (typeof window !== "undefined" && window.DEBUG_MODE) {
                if ((error as Error)?.name !== "NotAllowedError") {
                    logger.error({ error }, "GlobalTextArea.handlePaste failed");
                }
            }
        }
    }}
    onfocus={handleFocus}
    onblur={handleBlur}
></textarea>
<div bind:this={compositionMeasureRef} class="composition-measure" aria-hidden="true">{store.compositionNativeValue === undefined ? "" : `${store.compositionNativeValue}\u200b`}</div>

<style>
.global-textarea {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
    resize: none;
    overflow: hidden;
    /* The native IME anchors its candidate window to the caret inside this textarea. Without
       left/top padding or a border, that caret starts exactly at the left/top where
       EditorOverlay places the textarea, i.e. at the displayed composition start (#5501).
       The right padding leaves room for the caret after the composition. */
    padding: 0 4px 0 0;
    border: 0;
    outline: none;
    /* Prevent the hidden textarea from extending the document width and causing horizontal scrollbars */
    contain: layout;
}
.global-textarea[data-idle-text],
.global-textarea.wrapped-ime {
    box-sizing: border-box;
    padding: 0;
    /* The layout helper reveals native paint only in the preedit's line boxes.
       Outside preedit the item retains its syntax and search colors. */
    clip-path: inset(0 0 100% 0);
}
.composition-measure {
    position: fixed;
    top: 0;
    left: 0;
    width: 1px;
    height: auto;
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    border: 0;
    visibility: hidden;
    pointer-events: none;
    z-index: -1;
}
:global(.ime-input) {
    z-index: 10;
    color: transparent;
    background-color: transparent;
}
</style>
