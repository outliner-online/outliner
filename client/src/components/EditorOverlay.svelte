<script lang="ts">
import { getLogger } from "../lib/logger";
const logger = getLogger("EditorOverlay");

import { createSubscriber, SvelteSet } from "svelte/reactivity";
import { createEventDispatcher, onDestroy, onMount } from 'svelte';
import type { CursorPosition, SelectionRange } from '../stores/EditorOverlayStore.svelte';
import { editorOverlayStore as store } from '../stores/EditorOverlayStore.svelte';
import { escapeId, getMeasurementSpan } from '../utils/domUtils';
import {
    convertClientRectsToOverlayRects,
    createRangeForOffsets,
    findTextPositionInElement,
    mergeRectsIntoLines,
    type OverlayRect,
    VISUAL_NODE_ROOT_ATTRIBUTE,
} from '../lib/selectionGeometry';
import {
    getItemSelectionInterval,
    resolveSelectionFragments,
    type SelectionFragment,
    type SelectionRangeItem,
} from '../lib/selection/selectionContent';
import {
    type NormalizedSelection,
    selectionCoversContent,
    textSelectionEndpoints,
    textSelectionOffsetBounds,
} from '../lib/selection/selectionEndpoints';
import { presenceStore } from '../stores/PresenceStore.svelte';
import { aliasPickerStore } from '../stores/AliasPickerStore.svelte';
import { hasStructuredClipboardSelection, isEditorClipboardEvent } from '../lib/KeyEventHandler';

// store API (functions only) - keep the store as receiver so `this` stays bound
const stopCursorBlink = () => store.stopCursorBlink();

// Debug mode
let DEBUG_MODE = $state(false);
// Dispatch event to parent
const dispatch = createEventDispatcher();

// Object mapping cursor position and item position information
interface CursorPositionMap {
    [itemId: string]: {
        elementRect: DOMRect;
        textElement: HTMLElement;
        lineHeight: number;
        fontProperties: {
            fontFamily: string;
            fontSize: string;
            fontWeight: string;
            letterSpacing: string;
        };
    };
}

// Reactively manage state such as cursor position and selection range
let positionMap = $state<CursorPositionMap>({});
// Invalidates DOM-measured node fragments when a visual block resizes without
// changing the document structure (for example, while Layout children mount).
let visualNodeGeometryVersion = $state(0);
// Derived values tracking store content
let cursorList = $state<CursorPosition[]>([]);
let selectionList = $state<SelectionRange[]>([]);
let allSelections = $derived.by(() => Object.values(store.selections));
let clipboardRef: HTMLTextAreaElement;
let localActiveItemId = $state<string | null>(null);
// Blinking is CSS-driven; the epoch only restarts the animation phase (see .cursor.active below)
let blinkEpoch = $derived(store.cursorBlinkEpoch);
// Picker visibility is a plain class field. Track its events independently because
// a blink restart while the picker is open can already have cleared animationPaused.
let aliasPickerOpen = $state(aliasPickerStore.isVisible);
let blinkPaused = $derived(store.animationPaused || aliasPickerOpen);

// Capture both element and window focus transitions. Read the current DOM state
// on invalidation, including when an already-focused proxy is registered.
const observeFocus = createSubscriber(update => {
    // Removing a focused picker can synchronously fire blur during a Svelte
    // template update. Invalidate after that update and read live DOM state.
    const invalidate = () => queueMicrotask(update);
    window.addEventListener('focus', invalidate, true);
    window.addEventListener('blur', invalidate, true);
    return () => {
        window.removeEventListener('focus', invalidate, true);
        window.removeEventListener('blur', invalidate, true);
    };
});
const ownsInputFocus = $derived.by(() => {
    observeFocus();
    const proxy = store.getTextareaRef();
    return !!proxy && document.activeElement === proxy && document.hasFocus();
});
const renderedCursors = $derived(ownsInputFocus
    ? cursorList
    : cursorList.filter(cursor => (cursor.userId ?? "local") !== "local"));

// References to DOM elements
let overlayRef: HTMLDivElement;
let measureCanvas: HTMLCanvasElement | null = null;
let measureCtx: CanvasRenderingContext2D | null = null;

let lastScrolledCursorId = '';
let lastScrolledOffset = -1;
let lastScrolledCompositionTop = Number.NaN;
let lastScrolledCompositionValue: string | undefined;
let lastCompositionGeometryVersion = -1;
let forceScrollNext = false;
let userScrollActive = false;

function handleUserScroll() {
    userScrollActive = true;
}
let lastVisualViewportHeight = typeof window !== 'undefined' && window.visualViewport ? window.visualViewport.height : 0;

function handleVisualViewportResize() {
    if (typeof window !== 'undefined' && window.visualViewport) {
        const currentHeight = window.visualViewport.height;
        if (Math.abs(currentHeight - lastVisualViewportHeight) > 1) {
            forceScrollNext = true;
            if (window.innerWidth <= 768) userScrollActive = false;
            lastVisualViewportHeight = currentHeight;
        }
    }
    debouncedUpdatePositionMap();
}

function handleVisualViewportScroll() {
    debouncedUpdatePositionMap();
}

// Alternative text measurement method for test environment (jsdom) or environments where Canvas initialization fails
function measureTextWidthFallback(itemId: string, text: string): number {
    const itemInfo = positionMap[itemId];
    if (!itemInfo) return 0;

    const { fontProperties } = itemInfo;

    // First, attempt to measure accurately via DOM (especially for stripped environments without canvas but with DOM)
    if (typeof document !== 'undefined') {
        const span = getMeasurementSpan();
        if (span) {
            span.style.fontFamily = fontProperties.fontFamily || '';
            span.style.fontSize = fontProperties.fontSize || '';
            span.style.fontWeight = fontProperties.fontWeight || '';
            span.style.letterSpacing = fontProperties.letterSpacing || '';
            span.textContent = text;
            const spanWidth = span.getBoundingClientRect().width;
            if (spanWidth > 0) {
                return spanWidth;
            }
        }
    }

    // Fallback: Calculate estimated text width based on font properties (e.g. in pure JSDOM tests where rects are 0)
    let wideCharRegex: RegExp;
    try {
        // Attempt to use modern Unicode property escapes to capture emojis and full-width chars
        wideCharRegex = new RegExp(
            '[\\u1100-\\u115F\\u2329\\u232A\\u2E80-\\u303E\\u3040-\\u33FF\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uA960-\\uA97F\\uAC00-\\uD7A3\\uF900-\\uFAFF\\uFE10-\\uFE19\\uFE30-\\uFE6F\\uFF00-\\uFF60\\uFFE0-\\uFFE6]|\\p{Emoji_Presentation}|\\p{Extended_Pictographic}',
            'u'
        );
    } catch (_e) {
        // Fallback for older JS engines
        wideCharRegex = /[\u1100-\u115F\u2329\u232A\u2E80-\u303E\u3040-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/;
    }

    // Safely segment text to handle complex graphemes (like multi-byte emojis)
    const segments = typeof Intl !== 'undefined' && Intl.Segmenter
        ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)).map(s => s.segment)
        : Array.from(text);

    let width = 0;
    const fontSize = parseFloat(fontProperties.fontSize) || 16;

    for (const char of segments) {
        if (wideCharRegex.test(char)) {
            // Wide characters (Kanji, Hangul, Emojis, etc.) are close to the font size
            width += fontSize * 0.9;
        } else {
            // Half-width characters
            width += fontSize * 0.5;
        }
    }
    return width;
}

function colorWithAlpha(baseColor: string | undefined, alpha: number, fallback: string): string {
    if (!baseColor) return fallback;
    const color = baseColor.trim();

    const hslMatch = color.match(/^hsla?\(([^)]+)\)$/i);
    if (hslMatch) {
        const parts = hslMatch[1].split(",").map(part => part.trim());
        if (parts.length >= 3) {
            const [h, s, l] = parts;
            return `hsla(${h}, ${s}, ${l}, ${alpha})`;
        }
    }

    const rgbMatch = color.match(/^rgba?\(([^)]+)\)$/i);
    if (rgbMatch) {
        const parts = rgbMatch[1].split(",").map(part => part.trim());
        if (parts.length >= 3) {
            const [r, g, b] = parts;
            return `rgba(${parseFloat(r)}, ${parseFloat(g)}, ${parseFloat(b)}, ${alpha})`;
        }
    }

    if (color.startsWith("#")) {
        let hex = color.slice(1);
        if (hex.length === 3) {
            hex = hex.split("").map(ch => ch + ch).join("");
        }
        if (hex.length === 6) {
            const r = parseInt(hex.slice(0, 2), 16);
            const g = parseInt(hex.slice(2, 4), 16);
            const b = parseInt(hex.slice(4, 6), 16);
            return `rgba(${r}, ${g}, ${b}, ${alpha})`;
        }
    }

    return fallback;
}

function getSelectionStyle(sel: SelectionRange) {
    const baseColor = sel.color || presenceStore.users[sel.userId || ""]?.color;
    return {
        fill: colorWithAlpha(baseColor, 0.25, "rgba(0, 120, 215, 0.25)"),
        // A whole Grid or Calendar is highlighted by tint and edge, not by a wash:
        // the character fill over a block that dense would hide what is selected.
        nodeFill: colorWithAlpha(baseColor, 0.12, "rgba(0, 120, 215, 0.12)"),
        outline: colorWithAlpha(baseColor, 0.18, "rgba(0, 120, 215, 0.1)"),
        edge: colorWithAlpha(baseColor, 0.7, "rgba(0, 120, 215, 0.7)"),
        markerStart: colorWithAlpha(baseColor, 0.85, "#0078d7"),
        markerEnd: colorWithAlpha(baseColor, 0.7, "#ff4081"),
    };
}

// Helper function to resolve tree container
function resolveTreeContainer(): HTMLElement | null {
    if (overlayRef) {
        const fromOverlay = overlayRef.closest('.tree-container');
        if (fromOverlay instanceof HTMLElement) return fromOverlay;
    }

    const fallback = document.querySelector('.tree-container');
    if (fallback instanceof HTMLElement) return fallback;

    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
        logger.warn('EditorOverlay: tree container element not found');
    }
    return null;
}

// Helper function to update textarea position
function updateTextareaPosition() {
    try {
        if (aliasPickerStore.isVisible && !store.compositionOwner) return;
        const textareaRef = store.getTextareaRef();
        if (!textareaRef || !overlayRef) return;
        const owner = store.compositionOwner;
        const nativeCaret = store.refreshCompositionLayout();
        if (owner && !nativeCaret) return;
        const lastCursor = owner ? store.cursors[owner.cursorId] : store.getLastActiveCursor();
        if (!lastCursor) return;

        updatePositionMap();
        const itemInfo = positionMap[lastCursor.itemId];
        if (!itemInfo) {
            debouncedUpdatePositionMap();
            return;
        }
        const treeContainer = resolveTreeContainer();
        if (!treeContainer) return;
        const treeContainerRect = treeContainer.getBoundingClientRect();

        // Focused Text uses the same full surface before and during composition.
        const anchorOffset = store.isComposing && !owner
            ? Math.max(0, lastCursor.offset - store.compositionLength)
            : lastCursor.offset;
        const pos = calculateCursorPixelPosition(lastCursor.itemId, anchorOffset);
        if (!pos) return;
        if (!owner && !textareaRef.hasAttribute("data-idle-text")) {
            const lineTop = caretLineTop(itemInfo, anchorOffset);
            textareaRef.style.setProperty('left', `${treeContainerRect.left + pos.left + window.scrollX}px`, 'important');
            textareaRef.style.setProperty('top', `${(lineTop ?? treeContainerRect.top + pos.top) + window.scrollY}px`, 'important');
        }

        // Native selection can move to an earlier clause without changing any
        // logical caret. Follow its focus, never the canonical composition end.
        const scrollOffset = nativeCaret?.offset ?? lastCursor.offset;
        const nativeValue = owner ? store.compositionNativeValue : undefined;
        const inputChanged = lastScrolledCursorId !== lastCursor.itemId
            || lastScrolledOffset !== scrollOffset
            || nativeValue !== lastScrolledCompositionValue;
        if (inputChanged) userScrollActive = false;
        if (owner && lastCompositionGeometryVersion !== store.compositionGeometryVersion) {
            lastCompositionGeometryVersion = store.compositionGeometryVersion;
            forceScrollNext = true;
            userScrollActive = false;
        }
        const nativeLineMoved = !!nativeCaret && nativeCaret.top !== lastScrolledCompositionTop;
        if (!userScrollActive && (forceScrollNext || inputChanged || nativeLineMoved)) {
            forceScrollNext = false;
            lastScrolledCursorId = lastCursor.itemId;
            lastScrolledOffset = scrollOffset;
            lastScrolledCompositionValue = nativeValue;
            lastScrolledCompositionTop = nativeCaret?.top ?? Number.NaN;
            const scrollPos = store.isComposing && !owner
                ? (calculateCursorPixelPosition(lastCursor.itemId, lastCursor.offset) || pos)
                : pos;
            const viewportTop = (nativeCaret?.top ?? treeContainerRect.top + scrollPos.top) + window.scrollY;
            const cursorHeight = nativeCaret?.height ?? (itemInfo.lineHeight || 20);
            const viewportBottom = viewportTop + cursorHeight;

            let stickyHeaderHeight = 80;
            const computedHeaderHeight = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--toolbar-height'));
            if (Number.isFinite(computedHeaderHeight) && computedHeaderHeight > 0) stickyHeaderHeight = computedHeaderHeight;
            const vv = window.visualViewport;
            const vvHeight = vv?.height ?? (window.innerHeight || document.documentElement.clientHeight);
            const vvOffsetTop = vv?.offsetTop ?? 0;
            const mobileToolbarHeight = document.querySelector(".mobile-action-toolbar")?.getBoundingClientRect().height ?? 0;
            const bandTop = window.scrollY + vvOffsetTop + stickyHeaderHeight;
            const bandBottom = window.scrollY + vvOffsetTop + vvHeight - mobileToolbarHeight;
            const margin = 20;
            const scrollBehavior = owner || (vv && vv.height < window.innerHeight) ? "auto" : "smooth";
            if (viewportTop < bandTop) {
                window.scrollTo({ top: viewportTop - vvOffsetTop - stickyHeaderHeight - margin, behavior: scrollBehavior });
            } else if (viewportBottom > bandBottom) {
                window.scrollTo({ top: viewportBottom - vvHeight + mobileToolbarHeight - vvOffsetTop + margin, behavior: scrollBehavior });
            }
        }
    } catch (error) {
        logger.error({ error }, "Error in updateTextareaPosition");
    }
}

// Reactively sync cursors and selections when store state changes.
// We use a Svelte 5 $effect to avoid manual subscriptions and setTimeouts.
const syncCursors = () => {
    cursorList = Object.values(store.cursors);
    selectionList = Object.values(store.selections);
};

$effect(() => {
    // Track store.cursors and store.selections reactively
    void store.cursors;
    void store.selections;
    void store.isComposing;
    void store.compositionOwner;
    void store.compositionNativeValue;
    void store.compositionSelection;
    void store.compositionGeometryVersion;

    // Ensure update logic runs after microtask to let other state settle,
    // avoiding synchronous tracking that might loop
    let isCancelled = false;
    queueMicrotask(() => {
        if (isCancelled) return;
        try {
            updatePositionMap();
            syncCursors();
            if (typeof window !== 'undefined' && import.meta.env.MODE !== "production") {
                window.__selectionList = selectionList;
            }
            updateTextareaPosition();
        } catch (e) {
            logger.warn('Failed to reactively update editor overlay:', e);
        }
    });

    return () => {
        isCancelled = true;
    };
});

// Update position in response to change notification (eliminate polling)
onMount(() => {
    // setup text measurement without DOM mutations
    // Since Canvas API is not supported in jsdom environment,
    // Initialize only in browser environment where Canvas is implemented
    if (typeof document !== 'undefined' && typeof HTMLCanvasElement !== 'undefined') {
        // jsdom-specific check: navigator properties in jsdom differ from browsers
        // Also Node.js environment if process is defined
        const isJsdom = (typeof navigator !== 'undefined' &&
                        navigator.userAgent.includes('jsdom')) ||
                        (typeof process !== 'undefined' && process.versions && process.versions.node);



        if (!isJsdom) {
            try {
                measureCanvas = document.createElement('canvas');
                // Use fallback if Canvas context is not available
                measureCtx = measureCanvas.getContext ? measureCanvas.getContext('2d') : null;
                if (!measureCtx) {
                    logger.warn('Canvas 2D context not available, using fallback text measurement');
                }
            } catch (error) {
                // Canvas API might not be available in test environments or specific browsers
                logger.warn('Canvas API not available, using fallback text measurement:', error);
                measureCtx = null;
            }
        } else {
            logger.warn('Canvas API not available in jsdom environment, using fallback text measurement');
            measureCtx = null;
        }
    } else {
        logger.warn('Canvas API not available in this environment, using fallback text measurement');
        measureCtx = null;
    }

    // Initialization
    try {
        syncCursors();
        if (typeof window !== 'undefined' && import.meta.env.MODE !== "production") {
                    window.__selectionList = selectionList;
                }
        updateTextareaPosition();
        updatePositionMap();
    } catch (error) {
        logger.warn('Failed to update textarea position on init:', error);
    }

});

// Helper function to perform more accurate text measurement

function measureTextWidthCanvas(itemId: string, text: string): number {
    const itemInfo = positionMap[itemId];
    if (!itemInfo) return 0;

    // Use fallback if Canvas context is not available
    if (!measureCtx) {
        return measureTextWidthFallback(itemId, text);
    }

    const { fontProperties } = itemInfo;
    const font = `${fontProperties.fontWeight} ${fontProperties.fontSize} ${fontProperties.fontFamily}`.trim();
    try {
        measureCtx.font = font;
    } catch {
        // Intentionally empty - catch potential errors without further handling
    }
    const m = measureCtx.measureText(text);
    return m.width || 0;
}

// Compensation used by selection geometry and legacy cursor positioning.
const SELECTION_TOP_ADJUST = 4;

function measureCollapsedRange(textElement: HTMLElement, offset: number): DOMRect | undefined {
    const position = findTextPositionInElement(textElement, offset);
    if (!position) return;
    const range = document.createRange();
    const safeOffset = Math.max(0, Math.min(position.offset, position.node.textContent?.length || 0));
    range.setStart(position.node, safeOffset);
    range.collapse(true);
    return range.getClientRects()[0] ?? range.getBoundingClientRect();
}

/**
 * Viewport top of the line box that holds the caret at `offset`, or null without text layout.
 *
 * A collapsed Range reports the caret's own font box; with CSS half-leading that box sits
 * (lineHeight - height) / 2 below the top of its line. The hidden textarea
 * uses the item's font and line height, so it needs the same line origin.
 */
function caretLineTop(itemInfo: { textElement: HTMLElement; lineHeight: number }, offset: number): number | null {
    if (!Number.isFinite(itemInfo.lineHeight)) return null;
    const rect = measureCollapsedRange(itemInfo.textElement, offset);
    if (!rect || rect.height <= 0) return null;
    return rect.top - (itemInfo.lineHeight - rect.height) / 2;
}

function measureLocalTextCaret(cursor: CursorPosition) {
    const itemInfo = positionMap[cursor.itemId];
    if ((cursor.userId ?? 'local') !== 'local' || !overlayRef || !itemInfo) return;
    const { textElement } = itemInfo;
    if (!textElement.closest('.outliner-item[data-node-kind="text"]:not(.page-title)')) return;

    const lineHeight = parseFloat(getComputedStyle(textElement).lineHeight);
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;
    const isEmpty = !textElement.textContent;
    // An empty editing span reserves its first line with min-height: 1lh.
    const rect = isEmpty ? textElement.getBoundingClientRect() : measureCollapsedRange(textElement, cursor.offset);
    if (!rect || rect.height <= 0) return;
    const overlayRect = overlayRef.getBoundingClientRect();
    return {
        left: rect.left - overlayRect.left,
        top: rect.top - overlayRect.top - (isEmpty ? 0 : (lineHeight - rect.height) / 2),
        height: `${lineHeight}px`,
    };
}

// Function to calculate pixel position of selection range
function calculateCursorPixelPosition(itemId: string, offset: number): { left: number; top: number } | null {
    const itemInfo = positionMap[itemId];
    if (!itemInfo) {
        if (typeof window !== 'undefined' && window.DEBUG_MODE) {
            logger.debug(`calculateCursorPixelPosition: no itemInfo for ${itemId}`, Object.keys(positionMap));
        }
        // Skip rendering if item info is missing
        return null;
    }
    const { textElement } = itemInfo;
    // Get tree container
    const treeContainer = resolveTreeContainer();
    if (!treeContainer) {
        if (typeof window !== 'undefined' && window.DEBUG_MODE) {
            logger.debug(`calculateCursorPixelPosition: tree container not found for ${itemId}`);
        }
        return null;
    }
    try {
        // Always measure anew to get the latest position information
        // Absolute position of tree container (reference point)
        const treeContainerRect = treeContainer.getBoundingClientRect();
        // Absolute position of text element
        const textRect = textElement.getBoundingClientRect();

        // Get text content
        const text = textElement.textContent || '';
        // Always left edge if empty text
        if (!text || text.length === 0) {
            const contentContainer = textElement.closest('.item-content-container');
            const contentRect = contentContainer?.getBoundingClientRect() || textRect;
            // Calculate position relative to the tree container
            const relativeLeft = contentRect.left - treeContainerRect.left;
            // Compensate for the .outliner-item's padding-top
            const relativeTop = contentRect.top - treeContainerRect.top + treeContainer.scrollTop - SELECTION_TOP_ADJUST;
            return { left: relativeLeft, top: relativeTop };
        }

        // Word wrap support: Prioritize Range API.
        // The same offset -> DOM position mapping is used by the selection fragments below.
        const caretRect = measureCollapsedRange(textElement, offset);
        if (caretRect) {
            // Calculate position relative to the tree container (not viewport)
            const relativeLeft = caretRect.left - treeContainerRect.left;
            // Compensate for the .outliner-item's padding-top
            const relativeTop = caretRect.top - treeContainerRect.top + treeContainer.scrollTop - SELECTION_TOP_ADJUST;
            return { left: relativeLeft, top: relativeTop };
        }

        // Fallback: Measure width with Canvas (do not modify DOM)
        const textBeforeCursor = text.substring(0, offset);
        const cursorWidth = measureTextWidthCanvas(itemId, textBeforeCursor);
        const contentContainer = textElement.closest('.item-content-container');
        const contentRect = contentContainer?.getBoundingClientRect() || textRect;
        // Calculate position relative to the tree container
        const relativeLeft = (contentRect.left - treeContainerRect.left) + cursorWidth;
        // Compensate for the .outliner-item's padding-top
        const relativeTop = contentRect.top - treeContainerRect.top + treeContainer.scrollTop - SELECTION_TOP_ADJUST;
        if (typeof window !== "undefined" && window.DEBUG_MODE) {
            logger.debug(`Cursor for ${itemId} at offset ${offset}:`, { relativeLeft, relativeTop });
        }
        return { left: relativeLeft, top: relativeTop };
    } catch (error) {
          logger.warn({ error }, "Error calculating cursor position");
        return null;
    }
}

/**
 * Calculate the visual rectangles covering a selected character interval of one item.
 *
 * A selection that wraps spans several visual lines, so this returns one rectangle per
 * line rather than a single unwrapped box. Geometry comes from the DOM Range API, which
 * already knows the real layout; the Canvas measurement below is only a fallback for
 * environments without layout (jsdom) and is clipped to the rendered text box.
 */
function calculateSelectionPixelFragments(
    itemId: string,
    startOffset: number,
    endOffset: number
): OverlayRect[] {
    // Do not display if start and end positions are the same
    if (startOffset === endOffset) {
        if (typeof window !== 'undefined' && window.DEBUG_MODE) {
            logger.debug(`calculateSelectionPixelFragments: zero-width selection for ${itemId}`);
        }
        return [];
    }

    const itemInfo = positionMap[itemId];
    if (!itemInfo) {
        if (typeof window !== 'undefined' && window.DEBUG_MODE) {
            logger.debug(`calculateSelectionPixelFragments: no itemInfo for ${itemId}`, Object.keys(positionMap));
        }
        return [];
    }

    const { textElement, lineHeight } = itemInfo;

    // Get tree container
    const treeContainer = resolveTreeContainer();
    if (!treeContainer) {
        if (typeof window !== 'undefined' && window.DEBUG_MODE) {
            logger.debug(`calculateSelectionPixelFragments: tree container not found for ${itemId}`);
        }
        return [];
    }

    try {
        // Always measure anew to get the latest position information
        const textRect = textElement.getBoundingClientRect();
        const treeContainerRect = treeContainer.getBoundingClientRect();
        const text = textElement.textContent || '';

        // Swap if start and end are reversed
        const actualStart = Math.max(0, Math.min(text.length, Math.min(startOffset, endOffset)));
        const actualEnd = Math.max(0, Math.min(text.length, Math.max(startOffset, endOffset)));

        const range = createRangeForOffsets(textElement, actualStart, actualEnd);
        if (range) {
            const fragments = mergeRectsIntoLines(
                convertClientRectsToOverlayRects(range.getClientRects(), treeContainerRect, {
                    scrollTop: treeContainer.scrollTop,
                    topAdjust: SELECTION_TOP_ADJUST,
                    // Wrapped highlights must never run past the rendered text box
                    clipLeft: textRect.left,
                    clipRight: textRect.right,
                })
            );

            if (fragments.length > 0) {
                if (typeof window !== "undefined" && window.DEBUG_MODE) {
                    logger.debug(`Selection fragments for ${itemId} from ${actualStart} to ${actualEnd}:`, fragments);
                }
                return fragments;
            }
        }

        // Fallback: measure with Canvas (no DOM geometry available, e.g. jsdom)
        const textBeforeStart = text.substring(0, actualStart);
        const selectedText = text.substring(actualStart, actualEnd);
        const startX = measureTextWidthCanvas(itemId, textBeforeStart);
        const measuredWidth = measureTextWidthCanvas(itemId, selectedText) || 5; // Minimum width

        const contentContainer = textElement.closest('.item-content-container');
        const contentRect = contentContainer?.getBoundingClientRect() || textRect;
        const contentLeft = contentRect.left - treeContainerRect.left;

        const relativeLeft = contentLeft + startX;
        const relativeTop = textRect.top - treeContainerRect.top + treeContainer.scrollTop - SELECTION_TOP_ADJUST;
        // Keep the fallback inside the rendered text box as well
        const availableWidth = (textRect.right - treeContainerRect.left) - relativeLeft;
        const width = availableWidth > 0 ? Math.min(measuredWidth, availableWidth) : measuredWidth;
        const height = lineHeight || textRect.height || 20;

        if (typeof window !== "undefined" && window.DEBUG_MODE) {
            logger.debug(`Selection (fallback) for ${itemId} from ${actualStart} to ${actualEnd}:`, {
                relativeLeft, relativeTop, width, height,
                selectedText: selectedText.replaceAll('\n', '\\n')
            });
        }

        return [{ left: relativeLeft, top: relativeTop, width, height }];
    } catch (error) {
          logger.error({ error }, "Error calculating selection range");
        return [];
    }
}

/**
 * Normalize a selection to document order, independently of anchor/focus direction.
 *
 * The order comes from the outline model the store owns, which falls back to rendered
 * order only for rows the outline does not list, such as the page title (#5025).
 */
function normalizeSelection(sel: SelectionRange): NormalizedSelection {
    return store.normalizeSelection(sel);
}

/**
 * The character interval of a selection that lives inside one Text item, or undefined.
 *
 * Only such a range is drawn from character rectangles alone; anything else - several
 * items, or a single atomic visual node between its own boundaries - goes through the
 * fragment model, which knows how to draw a node as a node (#5025).
 */
function singleItemTextRange(sel: SelectionRange): { startOffset: number; endOffset: number } | undefined {
    if (sel.startItemId !== sel.endItemId) return undefined;
    const endpoints = textSelectionEndpoints(sel);
    if (!endpoints) return undefined;
    return { startOffset: endpoints.startOffset, endOffset: endpoints.endOffset };
}

/**
 * Read back what the selection model needs to know about the items it spans.
 *
 * Everything comes from the rendered document: the kind each row publishes, the text it
 * actually shows, and - for a Layout's children, the only items rendered inside another
 * item - which item encloses it.
 */
function selectionRangeItems(itemIds: string[]): SelectionRangeItem[] {
    return itemIds.map(itemId => {
        const element = document.querySelector(`[data-item-id="${escapeId(itemId)}"]`);
        const nodeKind = element?.getAttribute('data-node-kind');
        const textElement = element?.querySelector('.item-text');
        const parent = element?.parentElement?.closest('[data-item-id]');
        return {
            itemId,
            isVisual: nodeKind !== null && nodeKind !== undefined && nodeKind !== 'text',
            textLength: textElement?.textContent?.length || 0,
            parentItemId: parent?.getAttribute('data-item-id') ?? undefined,
        };
    });
}

/**
 * The rectangle covering a whole visual node, taken from its root element (#5024).
 *
 * A Grid, Calendar or Layout owns no outline text, so its selection geometry is the box
 * the block occupies rather than any character range inside it. Returned as a list so the
 * caller renders node and text fragments through the same loop.
 */
function calculateNodeSelectionFragments(itemId: string): OverlayRect[] {
    // The rectangle is read directly from the DOM, so explicitly register the
    // ResizeObserver-driven signal as this render path's reactive dependency.
    void visualNodeGeometryVersion;
    const treeContainer = resolveTreeContainer();
    if (!treeContainer) return [];

    const root = document.querySelector(`[${VISUAL_NODE_ROOT_ATTRIBUTE}="${escapeId(itemId)}"]`);
    if (!root) return [];

    // No SELECTION_TOP_ADJUST here: that nudge lifts a character highlight from the glyph
    // box onto the line box it sits in. A block's measured box is already the whole block,
    // so the highlight lands on its edges exactly.
    return convertClientRectsToOverlayRects([root.getBoundingClientRect()], treeContainer.getBoundingClientRect(), {
        scrollTop: treeContainer.scrollTop,
    });
}

/** Rectangles to draw for one selection fragment, whichever kind it is. */
function selectionFragmentRects(fragment: SelectionFragment): OverlayRect[] {
    return fragment.kind === 'node'
        ? calculateNodeSelectionFragments(fragment.itemId)
        : calculateSelectionPixelFragments(fragment.itemId, fragment.startOffset, fragment.endOffset);
}

// Function to update position mapping when DOM changes
function updatePositionMap() {
    const newMap: CursorPositionMap = {};

    // Optimization: Instead of scanning the entire document,
    // we only populate information for items that are currently "active"
    // (i.e. have a cursor or are part of a selection).
    const idsToTrack = new SvelteSet<string>();

    // 1) Items with cursors
    for (const c of cursorList) {
        if (c.itemId) idsToTrack.add(c.itemId);
    }

    // 2) Items in selections
    for (const s of selectionList) {
        if (s.startItemId === s.endItemId) {
            idsToTrack.add(s.startItemId);
        } else {
            // Selection spans multiple items. We need to identify all items in between.
            // Since we use DOM order for selection rendering, we can find them via TreeWalker.
            const items = getItemsInRange(s.startItemId, s.endItemId);
            for (const id of items) idsToTrack.add(id);
        }
    }

    const root = document.querySelector(".outliner") || document.body;

    for (const itemId of idsToTrack) {
        // Targeted querySelector is O(1) in modern browsers
        const itemElement = root.querySelector(`.outliner-item[data-item-id="${escapeId(itemId)}"]`) as HTMLElement | null;
        if (!itemElement) continue;

        const textElement = itemElement.querySelector('.item-text');
        if (!textElement || !(textElement instanceof HTMLElement)) continue;

        // Get element position information
        const elementRect = itemElement.getBoundingClientRect();

        // Get computed style
        const styles = window.getComputedStyle(textElement);
        const lineHeight = parseFloat(styles.lineHeight) || textElement.getBoundingClientRect().height;

        // Save font-related properties
        const fontProperties = {
            fontFamily: styles.fontFamily,
            fontSize: styles.fontSize,
            fontWeight: styles.fontWeight,
            letterSpacing: styles.letterSpacing
        };

        newMap[itemId] = {
            elementRect,
            textElement,
            lineHeight,
            fontProperties
        };
    }

    positionMap = newMap;

    if (typeof window !== "undefined" && window.DEBUG_MODE) {
        logger.debug("Position map updated (targeted):", Object.keys(newMap));
    }
}

// Helper to get item IDs in range efficiently
function getItemsInRange(startId: string, endId: string): string[] {
    const startEl = document.querySelector(`[data-item-id="${escapeId(startId)}"]`);
    const endEl = document.querySelector(`[data-item-id="${escapeId(endId)}"]`);
    if (!startEl || !endEl) return [startId, endId].filter(id => id);

    const comparison = startEl.compareDocumentPosition(endEl);
    let firstEl: Element, lastEl: Element;
    if (comparison & Node.DOCUMENT_POSITION_FOLLOWING) {
        firstEl = startEl; lastEl = endEl;
    } else {
        firstEl = endEl; lastEl = startEl;
    }

    const root = document.querySelector(".outliner") || document.body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
        acceptNode(node) {
            return (node as Element).hasAttribute("data-item-id")
                ? NodeFilter.FILTER_ACCEPT
                : NodeFilter.FILTER_SKIP;
        },
    });
    walker.currentNode = firstEl;
    const items = [];
    while (walker.currentNode) {
        const current = walker.currentNode as HTMLElement;
        const id = current.getAttribute("data-item-id")!;
        items.push(id);
        if (current === lastEl) break;
        if (!walker.nextNode()) break;
    }
    return items;
}

// MutationObserver to monitor DOM changes
let mutationObserver: MutationObserver;
let visualNodeResizeObserver: ResizeObserver | undefined;

/**
 * Observe the actual blocks used for atomic selection geometry. Layout children
 * finish measuring asynchronously without necessarily mutating the DOM, so a
 * MutationObserver alone can leave an already-rendered selection at the block's
 * old height.
 */
function observeVisualNodeSizes() {
    if (!visualNodeResizeObserver) return;
    document.querySelectorAll(`[${VISUAL_NODE_ROOT_ATTRIBUTE}]`).forEach(element => {
        visualNodeResizeObserver?.observe(element);
    });
}

// Variable to debounce (rate limit) position map updates
let updatePositionMapTimer: ReturnType<typeof setTimeout>;

// Update position map with debounce
function debouncedUpdatePositionMap() {
    clearTimeout(updatePositionMapTimer);
    updatePositionMapTimer = setTimeout(() => {
        if (!aliasPickerStore.isVisible) {
            updatePositionMap();
            updateTextareaPosition();
        }
    }, 100);
}

// Data reflection from store is guaranteed by MutationObserver and onMount initialization

// Set up MutationObserver to monitor DOM changes
onMount(() => {
    // Create initial position map
    updatePositionMap();

    // Monitor copy event (hook at capture stage to ensure capture)
    document.addEventListener('copy', handleCopy as EventListener, true);
    // Monitor cut event
    document.addEventListener('cut', handleCut as EventListener);
    // Monitor paste event (multi-line paste)
    document.addEventListener('paste', handlePaste as EventListener);
    // Fallback when Ctrl+C is pressed (for E2E environment)
    const keydownHandler = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
            // Only mirror the item selection when the editor owns the focus
            if (!isEditorClipboardEvent(e)) return;
            try {
                let txt = store.getSelectedText('local');
                if (!txt) {
                    const sels = Object.values(store.selections || {}) as SelectionRange[];
                    const boxSel = sels.find(s => s.isBoxSelection && s.boxSelectionRanges && s.boxSelectionRanges.length);
                    if (boxSel) {
                        const lines: string[] = [];
                        for (const r of boxSel.boxSelectionRanges!) {
                            const full = getTextByItemId(r.itemId);
                            const s = Math.max(0, Math.min(full.length, Math.min(r.startOffset, r.endOffset)));
                            const ee = Math.max(0, Math.min(full.length, Math.max(r.startOffset, r.endOffset)));
                            lines.push(full.substring(s, ee));
                        }
                        txt = lines.join('\n');
                    }
                }
                if (typeof window !== 'undefined' && txt) {
                    (window as typeof window & { lastCopiedText?: string }).lastCopiedText = txt;
                }
            } catch {
                // Intentionally empty - catch potential errors without further handling
            }
        }
    };
    document.addEventListener('keydown', keydownHandler as EventListener);


    // Simplify MutationObserver - instead of recalculating immediately after change detection,
    // Limit frequency using debounce
    mutationObserver = new MutationObserver(() => {
        if (!aliasPickerStore.isVisible) {
            observeVisualNodeSizes();
            debouncedUpdatePositionMap();
        }
    });

    if (typeof ResizeObserver !== 'undefined') {
        visualNodeResizeObserver = new ResizeObserver(() => {
            if (!aliasPickerStore.isVisible) {
                visualNodeGeometryVersion++;
                debouncedUpdatePositionMap();
            }
        });
        observeVisualNodeSizes();
    }

    // Observe only structural changes under the tree container to avoid
    // feedback from our own overlay class/style updates.
    const rootToObserve = document.querySelector('.tree-container') || document.body;
    mutationObserver.observe(rootToObserve, {
        childList: true,
        subtree: true,
        // Do not observe attributes to avoid loops on style/class changes
        attributes: false
    });

    // Update position map on resize or scroll
    window.addEventListener('resize', debouncedUpdatePositionMap);
    window.addEventListener('wheel', handleUserScroll, { passive: true });
    window.addEventListener('touchmove', handleUserScroll, { passive: true });
    window.addEventListener('scroll', handleUserScroll, { passive: true });

    const treeContainer = resolveTreeContainer();
    if (treeContainer) {
        treeContainer.addEventListener('scroll', debouncedUpdatePositionMap);
        treeContainer.addEventListener('scroll', handleUserScroll, { passive: true });
    }

    // Register visualViewport listeners to track mobile keyboard appearances
    if (typeof window !== 'undefined' && window.visualViewport) {
        window.visualViewport.addEventListener("resize", handleVisualViewportResize);
        window.visualViewport.addEventListener("scroll", handleVisualViewportScroll);
    }


    // If there is an active cursor in the initial state, start blinking after a short delay
    setTimeout(() => {
        if (cursorList.some(cursor => cursor.isActive)) {
            store.startCursorBlink();
        }
    }, 200);
});

// While AliasPicker is open, fully disconnect observers and pause blinking (subscribe via window event)
onMount(() => {
    const handler = (e: CustomEvent) => {
        const open = !!(e?.detail as { visible?: boolean })?.visible;
        aliasPickerOpen = open;
        try {
            if (open) {
                // stop observing DOM changes to avoid feedback loops
                if (mutationObserver) mutationObserver.disconnect();
                // stop blinking to avoid periodic updates
                stopCursorBlink();
            } else {
                // resume observing and recalc once
                if (mutationObserver) {
                    try {
                        mutationObserver.observe(document.body, {
                            childList: true,
                            subtree: true,
                            attributes: true,
                            attributeFilter: ['style', 'class']
                        });
                    } catch {
                        // Intentionally empty - catch potential errors without further handling
                    }
                }
                // resume blinking now that the picker no longer suppresses the caret
                if (cursorList.some(cursor => cursor.isActive)) {
                    store.startCursorBlink();
                }
                debouncedUpdatePositionMap();
            }
        } catch {
            // Intentionally empty - catch potential errors without further handling
        }
    };
    try { window.addEventListener('aliaspicker-visibility', handler as EventListener); } catch {
        // Intentionally empty - catch potential errors without further handling
    }
    return () => { try { window.removeEventListener('aliaspicker-visibility', handler as EventListener); } catch {
        // Intentionally empty - catch potential errors without further handling
    } };
});

onDestroy(() => {
    // Disconnect MutationObserver
    if (mutationObserver) {
        mutationObserver.disconnect();
    }
    visualNodeResizeObserver?.disconnect();

    // Remove copy event listener
    document.removeEventListener('copy', handleCopy as EventListener, true);
    // Remove cut event listener
    document.removeEventListener('cut', handleCut as EventListener);
    // Remove paste event listener
    document.removeEventListener('paste', handlePaste as EventListener);

    // Remove event listeners
    window.removeEventListener('resize', debouncedUpdatePositionMap);
    window.removeEventListener('wheel', handleUserScroll);
    window.removeEventListener('touchmove', handleUserScroll);
    window.removeEventListener('scroll', handleUserScroll);

    const treeContainer = resolveTreeContainer();
    if (treeContainer) {
        treeContainer.removeEventListener('scroll', debouncedUpdatePositionMap);
        treeContainer.removeEventListener('scroll', handleUserScroll);
    }

    if (typeof window !== 'undefined' && window.visualViewport) {
        window.visualViewport.removeEventListener("resize", handleVisualViewportResize);
        window.visualViewport.removeEventListener("scroll", handleVisualViewportScroll);
    }

    // Clear timer
    clearTimeout(updatePositionMapTimer);

    // Stop cursor blink timer
    stopCursorBlink();
});

// Safely get current text from item ID (DOM -> active textarea -> Yjs order)
function getTextByItemId(itemId: string): string {
  // 1) .item-text in DOM
  const el = document.querySelector(`[data-item-id="${escapeId(itemId)}"] .item-text`) as HTMLElement | null;
  if (el && el.textContent) return el.textContent;

  // 2) Active textarea
  try {
    const ta = store.getTextareaRef?.();
    const activeId = store.getActiveItem?.();
    if (ta && activeId === itemId) {
      return ta.value || "";
    }
  } catch {
    // Intentionally empty - catch potential errors without further handling
  }

  // 3) Search from generalStore
  try {
    const W = (typeof window !== 'undefined') ? window : null;
    const gs = W?.generalStore;
    const page = gs?.currentPage;
    const items = page?.items;
    const len = items?.length ?? 0;
    for (let i = 0; i < len; i++) {
      const typedItems = items as object as { at?: (i: number) => { id: string, text?: string }, [key: number]: { id: string, text?: string } };
      const it = typedItems!.at ? typedItems.at(i) : typedItems![i];
      if (it?.id === itemId) {
        return String(it?.text ?? "");
      }
    }
  } catch {
    // Intentionally empty - catch potential errors without further handling
  }
  return "";
}

// Copy multiple item selection to clipboard
function handleCopy(event: ClipboardEvent) {
  // Debug info
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`handleCopy called`);
  }

  // The listener is on document (capture), so it also sees copies made in other
  // inputs or over plain page text. Leave those to the browser.
  if (!isEditorClipboardEvent(event)) return;

  // A selection that spans component blocks (Grid/Calendar) is copied by
  // KeyEventHandler.handleCopy, which keeps the bindings in the structured
  // payload. Writing plain text here would overwrite that system clipboard
  // entry and lose the blocks on paste.
  if (hasStructuredClipboardSelection()) return;

  // Do nothing if no selection (reference store directly to avoid reactive lag)
  const selections = Object.values(store.selections).filter(sel =>
    selectionCoversContent(sel)
  );

  if (selections.length === 0) return;

  // Get text of selection range
  const selectedText = store.getSelectedText('local');

  // Debug info
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`Selected text from store: "${selectedText}"`);
  }

  // Process rectangular selection (box selection) existence first
  const boxSel = selections.find((s) => s.isBoxSelection && s.boxSelectionRanges && s.boxSelectionRanges.length > 0);
  if (!selectedText && boxSel) {
    const lines: string[] = [];
    for (const r of boxSel.boxSelectionRanges!) {
      const full = getTextByItemId(r.itemId);
      const s = Math.max(0, Math.min(full.length, Math.min(r.startOffset, r.endOffset)));
      const e = Math.max(0, Math.min(full.length, Math.max(r.startOffset, r.endOffset)));
      lines.push(full.substring(s, e));
    }
    const rectText = lines.join('\n');

    if (rectText) {
      if (event.clipboardData) {
        event.preventDefault();
        event.clipboardData.setData('text/plain', rectText);
      }
      if (typeof navigator !== 'undefined' && !!(navigator as Navigator & { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard?.writeText) {
        (navigator as Navigator & { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard!.writeText(rectText).catch((err) => { logger.warn({ error: err }, "Failed to write to navigator.clipboard"); });
      }
      if (typeof window !== 'undefined') {
        (window as Window & typeof globalThis & { lastCopiedText?: string }).lastCopiedText = rectText;
      }
      if (clipboardRef) {
        clipboardRef.value = rectText;
      }
      return;
    }
  }

  // If selection text is obtained
  if (selectedText) {
    // Write to clipboard
    if (event.clipboardData) {
      // Prevent browser default copy behavior (only when setting manually)
      event.preventDefault();
      // Plain text format
      event.clipboardData.setData('text/plain', selectedText);

      // Save to global variable (for E2E test environment only)
      // Not used in production, but needed to verify copy content in E2E tests
      if (typeof window !== 'undefined') {
        (window as typeof window & { lastCopiedText?: string }).lastCopiedText = selectedText;
      }

      // Add VS Code specific metadata for multi-cursor selection
      const cursorInstances = store.getLocalCursorInstances();
      if (cursorInstances.length > 1) {
        // Get selected text for each cursor
        const multicursorText: string[] = [];

        // Collect selected text for each cursor
        cursorInstances.forEach((cursor: CursorPosition) => {
          const itemId = cursor.itemId;

          // Find selection range for the corresponding item
          const selection = Object.values(store.selections).find((sel: SelectionRange) =>
            sel.startItemId === itemId || sel.endItemId === itemId
          );

          if (selection) {
            // Get text of selection range
            const selText = store.getTextFromSelection(selection);
            if (selText) {
              multicursorText.push(selText);
            }
          }
        });

        // If multi-cursor text is obtained
        if (multicursorText.length > 0) {
          // Set VS Code specific metadata
          const vscodeMetadata = {
            version: 1,
            isFromEmptySelection: false,
            multicursorText: multicursorText,
            mode: 'plaintext',
            pasteMode: 'spread' // Default is spread
          };

          // Convert metadata to JSON string
          const vscodeMetadataStr = JSON.stringify(vscodeMetadata);

          // Set VS Code specific metadata
          event.clipboardData.setData('application/vscode-editor', vscodeMetadataStr);

          // Debug info
          if (typeof window !== 'undefined' && window.DEBUG_MODE) {
            logger.debug(`VS Code metadata added:`, vscodeMetadata);
          }
        }
      }

    // Save to global variable (for E2E test environment only)
    // Not used in production, but needed to verify copy content in E2E tests
    if (typeof window !== 'undefined' && selectedText) {
      (window as typeof window & { lastCopiedText?: string }).lastCopiedText = selectedText;
    }

      // In case of rectangular selection (box selection)
      // Currently not implemented, but may be implemented in the future
      // Here, simply treat as multi-line text
      if (selectedText.includes('\n')) {
        // Detect multi-line text
        const lineCount = selectedText.split(/\r?\n/).length;

        // Set VS Code specific metadata
        const vscodeMetadata = {
          version: 1,
          isFromEmptySelection: false,
          mode: 'plaintext',
          lineCount: lineCount
        };

        // Convert metadata to JSON string
        const vscodeMetadataStr = JSON.stringify(vscodeMetadata);

        // Set VS Code specific metadata
        event.clipboardData.setData('application/vscode-editor', vscodeMetadataStr);

        // Debug info
        if (typeof window !== 'undefined' && window.DEBUG_MODE) {
          logger.debug(`VS Code metadata added for multi-line text:`, vscodeMetadata);
        }
      }
    }

    // Always update hidden textarea to maintain test focus
    if (clipboardRef) {
      clipboardRef.value = selectedText;
    }

    // Also write to navigator.clipboard API (for compatibility in test environment)
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(selectedText).catch((err) => { logger.warn({ error: err }, "Failed to write to navigator.clipboard"); });
    }

    // Debug info
    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
      logger.debug(`Clipboard updated with: "${selectedText}"`);
    }
    return;
  }

  // Fallback processing when selection text cannot be obtained

  // Case of selection within a single item
  if (selections.length === 1 && selections[0].startItemId === selections[0].endItemId) {
    const sel = selections[0];
    const textEl = document.querySelector(`[data-item-id="${escapeId(sel.startItemId)}"] .item-text`) as HTMLElement;
    if (!textEl) return;

    const text = textEl.textContent || '';
    // A visual node has no character interval to copy as plain text (#5025).
    const bounds = textSelectionOffsetBounds(sel);
    if (!bounds) return;
    const selectedText = text.substring(bounds.low, bounds.high);

    // Debug info
    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
      logger.debug(`Single item selection: "${selectedText}"`);
    }

    // Write to clipboard
    if (event.clipboardData) {
      // Prevent browser default copy behavior
      event.preventDefault();
      event.clipboardData.setData('text/plain', selectedText);
    }
    // Write to navigator.clipboard as well (for Playwright compatibility)
    if (typeof navigator !== 'undefined' && !!(navigator as Navigator & { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard?.writeText) {
      (navigator as Navigator & { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard!.writeText(selectedText).catch((err) => { logger.warn({ error: err }, "Failed to write to navigator.clipboard"); });
    }

    // Always update hidden textarea to maintain test focus
    if (clipboardRef) {
      clipboardRef.value = selectedText;
    }
    return;
  }

  // Case of selection spanning multiple items
  // Get items in DOM order efficiently
  const allItemIds: string[] = [];
  const allItems: HTMLElement[] = [];
  const root = document.querySelector(".outliner") || document.body;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
          return (node as Element).hasAttribute("data-item-id")
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_SKIP;
      },
  });
  while (walker.nextNode()) {
      const el = walker.currentNode as HTMLElement;
      const id = el.getAttribute("data-item-id")!;
      allItems.push(el);
      allItemIds.push(id);
  }

  let combinedText = '';

  // Process each selection range
  for (const sel of selections) {
    // Selection within a single item
    if (sel.startItemId === sel.endItemId) {
      const textEl = document.querySelector(`[data-item-id="${sel.startItemId}"] .item-text`) as HTMLElement;
      if (!textEl) continue;

      const text = textEl.textContent || '';
      const bounds = textSelectionOffsetBounds(sel);
      if (!bounds) continue;

      combinedText += text.substring(bounds.low, bounds.high);
      if (combinedText && !combinedText.endsWith('\n')) {
        combinedText += '\n';
      }
      continue;
    }

    // Selection spanning multiple items
    const startIdx = allItemIds.indexOf(sel.startItemId);
    const endIdx = allItemIds.indexOf(sel.endItemId);

    if (startIdx === -1 || endIdx === -1) {
      if (typeof window !== 'undefined' && window.DEBUG_MODE) {
        logger.debug(`Start or end item not found in DOM: startIdx=${startIdx}, endIdx=${endIdx}`);
      }
      continue;
    }

    // Consider selection direction
    const isReversed = sel.isReversed || false;

    // Determine start and end indices
    const firstIdx = Math.min(startIdx, endIdx);
    const lastIdx = Math.max(startIdx, endIdx);

    // Debug info
    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
      logger.debug(`Multi-item selection: firstIdx=${firstIdx}, lastIdx=${lastIdx}, isReversed=${isReversed}`);
    }

    // Process each item within the selection range
    for (let i = firstIdx; i <= lastIdx; i++) {
      const item = allItems[i];
      const itemId = item.getAttribute('data-item-id')!;
      const textEl = item.querySelector('.item-text') as HTMLElement;

      if (!textEl) continue;

      const text = textEl.textContent || '';
      const len = text.length;

      // How much of this item the endpoints select, in document order (#5025).
      const interval = getItemSelectionInterval(itemId, normalizeSelection(sel), len);
      const startOff = interval?.startOffset ?? 0;
      const endOff = interval?.endOffset ?? 0;

      // Debug info
      if (typeof window !== 'undefined' && window.DEBUG_MODE) {
        logger.debug(`Item ${i} (${itemId}) offsets: start=${startOff}, end=${endOff}, text="${text.substring(startOff, endOff)}"`);
      }

      // Append text
      combinedText += text.substring(startOff, endOff);

      // Add newline except for the last item
      if (i < lastIdx) {
        combinedText += '\n';
      }
    }
  }

  // Remove trailing newline (if necessary)
  if (combinedText.endsWith('\n')) {
    combinedText = combinedText.slice(0, -1);
  }

  // Debug info
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`Final combined text: "${combinedText}"`);
  }

  // Write to clipboard
  if (combinedText) {
    if (event.clipboardData) {
      // Prevent browser default copy behavior
      event.preventDefault();
      event.clipboardData.setData('text/plain', combinedText);
    }
    // Write to navigator.clipboard as well (for Playwright compatibility)
    if (typeof navigator !== 'undefined' && !!(navigator as Navigator & { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard?.writeText) {
      (navigator as Navigator & { clipboard?: { writeText?: (text: string) => Promise<void> } }).clipboard!.writeText(combinedText).catch((err) => { logger.warn({ error: err }, "Failed to write to navigator.clipboard"); });
    }
    // Save to global variable (for E2E test environment only)
    // Not used in production, but needed to verify copy content in E2E tests
    if (typeof window !== 'undefined') {
      (window as Window & typeof globalThis & { lastCopiedText?: string }).lastCopiedText = combinedText;
    }
  }

  // Always update hidden textarea to maintain test focus
  if (clipboardRef && combinedText) {
    clipboardRef.value = combinedText;
  }
}

// Cut multiple item selection to clipboard
function handleCut(event: ClipboardEvent) {
  // Debug info
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`handleCut called`);
  }

  // Same ownership check as handleCopy: never cut item text on behalf of
  // another input or of a plain page selection.
  if (!isEditorClipboardEvent(event)) return;

  // Component blocks are cut by KeyEventHandler.handleCut for the same reason
  // handleCopy defers to it.
  if (hasStructuredClipboardSelection()) return;

  // Do nothing if no selection
  const selections = allSelections.filter(sel =>
    selectionCoversContent(sel)
  );

  if (selections.length === 0) return;

  // Prevent browser default cut behavior
  event.preventDefault();

  // Get selected text
  const selectedText = store.getSelectedText('local');

  // Save text to global variable (for E2E test environment only)
  // Not used in production, but needed to verify cut content in E2E tests
  if (typeof window !== 'undefined' && selectedText) {
    (window as typeof window & { lastCopiedText?: string }).lastCopiedText = selectedText;
    logger.debug(`Cut: Saved text to global variable: "${selectedText}"`);
  }

  // Execute copy process first
  handleCopy(event);

  // Delete selection range
  const cursors = store.getLocalCursorInstances();
  if (cursors.length > 0) {
    // Delete selection using the first cursor
    cursors[0].deleteSelection();
  }

  // Debug info
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`Cut operation completed`);
  }
}

// Notify parent of multi-line paste
function handlePaste(event: ClipboardEvent) {
  // GlobalTextArea/KeyEventHandler is authoritative when it already accepted
  // the paste (including Clipboard API fallback reads).
  if (event.defaultPrevented) return;

  // Same ownership check as handleCopy/handleCut: never intercept paste on behalf of
  // another input or of a plain page selection.
  if (!isEditorClipboardEvent(event)) return;

  // Provide fallback for paste to temporary textarea (#clipboard-test) for E2E tests
  // This path is for E2E test environment only and is not executed in production
  const target = event.target as HTMLTextAreaElement | null;
  if (target && (target.id === 'clipboard-test' || target.closest?.('#clipboard-test'))) {
    const dataText = event.clipboardData?.getData('text/plain') || '';
    const fallbackText = (typeof window !== 'undefined' && (window as typeof window & { lastCopiedText?: string })?.lastCopiedText) || '';
    const textToPaste = dataText || fallbackText;
    if (textToPaste) {
      event.preventDefault();
      // Paste into existing value
      const start = (target.selectionStart ?? target.value.length);
      const end = (target.selectionEnd ?? target.value.length);
      target.value = target.value.slice(0, start) + textToPaste + target.value.slice(end);
    }
    return;
  }

  const text = event.clipboardData?.getData('text/plain') || '';
  if (!text) return;

  // If there is a selection, delete selection before pasting
  const selections = allSelections.filter(sel =>
    selectionCoversContent(sel)
  );

  // Debug info
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`handlePaste called with text: "${text}"`);
    logger.debug(`Current selections:`, selections);
  }

  // Consider as multi-item paste if it is multi-line text
  if (text.includes('\n')) {
    event.preventDefault();
    const lines = text.split(/\r?\n/);

    // Debug info
    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
      logger.debug(`Multi-line paste detected, lines:`, lines);
      logger.debug(`Lines count: ${lines.length}`);
      lines.forEach((line, i) => logger.debug(`Line ${i}: "${line}"`));
    }

    // Notify selected range
    dispatch('paste-multi-item', {
      lines,
      selections,
      activeItemId: store.getActiveItem(),
      cursor: store.getLocalCursorInstances().find(cursor => cursor.isActive),
    });
    return;
  }

  // If selection spans multiple items, delete selection before pasting
  if (selections.some(sel => sel.startItemId !== sel.endItemId)) {
    event.preventDefault();

    // Treat single-line text as single-line array
    const lines = [text];

    // Debug info
    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
      logger.debug(`Multi-item selection paste detected, text: "${text}"`);
    }

    // Notify selected range
    dispatch('paste-multi-item', {
      lines,
      selections,
      activeItemId: store.getActiveItem(),
      cursor: store.getLocalCursorInstances().find(cursor => cursor.isActive),
    });
    return;
  }

  // Delete selection before pasting even if selection is within a single item
  if (selections.length > 0) {
    // Leave to browser default behavior if there is a selection
    // Cursor.insertText() method deletes selection before inserting text
    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
      logger.debug(`Single item selection paste, using default browser behavior`);
    }
    return;
  }

  // Leave to browser default behavior if there is no selection
  if (typeof window !== 'undefined' && window.DEBUG_MODE) {
    logger.debug(`No selection paste, using default browser behavior`);
  }
}
    // Temporary flag per selection box (remove class by setting to false in 300ms)
    let updatingFlags: Record<string, boolean> = $state({});
    // True if at least one selection is updating
    const anySelectionUpdating = $derived.by(() => {
        try {
            return Object.values(store.selections).some((s: SelectionRange & { isUpdating?: boolean }) => !!s?.isUpdating);
        } catch {
            return false;
        }
    });

    function setupUpdatingFlag(node: HTMLElement, key: string) {
        // Apply after microtask initially (to execute after Svelte's initial class setting)
        let mo: MutationObserver | undefined;
        queueMicrotask(() => {
            node.classList.add('selection-box-updating');
            mo = new MutationObserver(() => {
                if (!node.classList.contains('selection-box-updating')) {
                    node.classList.add('selection-box-updating');
                }
            });
            mo.observe(node, { attributes: true, attributeFilter: ['class'] });
            try {
                if (typeof window !== 'undefined' && window.DEBUG_MODE) {
                    logger.debug('EditorOverlay: setupUpdatingFlag set true for', key, 'class=', node.className);
                }
            } catch {
                // Intentionally empty - catch potential errors without further handling
            }
        });
        updatingFlags[key] = true; // Side effect for debugging (UI does not depend on this)
        const timer = setTimeout(() => {
            mo?.disconnect();
            node.classList.remove('selection-box-updating');
            updatingFlags[key] = false;
            try {
                if (typeof window !== 'undefined' && window.DEBUG_MODE) {
                    logger.debug('EditorOverlay: setupUpdatingFlag set false for', key, 'class=', node.className);
                }
            } catch (_e) { /* ignore */ }
        }, 1200);
        return {
            destroy() {
                clearTimeout(timer);
                node.classList.remove('selection-box-updating');
                delete updatingFlags[key];
                try {
                    if (typeof window !== 'undefined' && window.DEBUG_MODE) {
                        logger.debug('EditorOverlay: setupUpdatingFlag destroy for', key);
                    }
                } catch (_e) { /* ignore */ }
            },
        } as const;
    }
</script>

<div class="editor-overlay" bind:this={overlayRef} class:paused={blinkPaused}>
    <!-- Debug button -->
    {#if import.meta.env.DEV}
        <button type="button"
            class="debug-button"
            class:active={DEBUG_MODE}
            onclick={(e) => { e.stopPropagation(); DEBUG_MODE = !DEBUG_MODE; }}
            onmousedown={(e) => { e.stopPropagation(); }}
            onpointerdown={(e) => { e.stopPropagation(); }}
            onmouseup={(e) => { e.stopPropagation(); }}
            title="Toggle debug mode"
        >
            D
        </button>
    {/if}

    <!-- Hidden textarea for clipboard -->
    <textarea bind:this={clipboardRef} class="clipboard-textarea" aria-hidden="true" tabindex="-1"></textarea>
    <!-- Suppress selection and cursor while AliasPicker is displayed to avoid loops -->
    {#if !aliasPickerStore.isVisible || typeof window === 'undefined' || (window as typeof window & { navigator?: { webdriver?: boolean } })?.navigator?.webdriver}
    <!-- Rendering selection range -->
        {#if anySelectionUpdating}
            <div class="selection-box-updating" data-test-helper="updating-marker-global" style="display:none"></div>
        {/if}

    {#each Object.entries(store.selections) as [selKey, sel] (selKey)}

        {@const selectionStyle = getSelectionStyle(sel)}
        {#if selectionCoversContent(sel)}
            {#if sel.isBoxSelection && sel.boxSelectionRanges}
                <!-- In case of rectangular selection (box selection) -->
                {#each sel.boxSelectionRanges as range, index (`${selKey}-${range.itemId}-${index}`)}

                    {@const fragments = calculateSelectionPixelFragments(range.itemId, range.startOffset, range.endOffset)}

                    {#each fragments as rect, fragmentIndex (`${selKey}-${range.itemId}-${index}-${fragmentIndex}`)}
                        {@const isPageTitle = range.itemId === "page-title"}
                        {@const isFirstRange = index === 0}
                        {@const isLastRange = index === sel.boxSelectionRanges.length - 1}
                        {@const isStartItem = range.itemId === sel.startItemId}
                        {@const isEndItem = range.itemId === sel.endItemId}
                        {@const isFirstFragment = fragmentIndex === 0}
                        {@const isLastFragment = fragmentIndex === fragments.length - 1}

                        {@const boxKey = `${selKey}:${index}:${fragmentIndex}`}


                        <!-- Temporary marker (for test detection). Exists only while isUpdating=true -->
                        {#if sel.isUpdating}
                            <div class="selection-box-updating" data-test-helper="updating-marker" style="display:none"></div>
                        {/if}

                        <!-- Background of rectangular selection range -->
                        <div
                            use:setupUpdatingFlag={boxKey}
                            class="selection selection-box"
                            class:page-title-selection={isPageTitle}
                            class:selection-box-first={isFirstRange}
                            class:selection-box-last={isLastRange}
                            class:selection-box-start={isStartItem}
                            class:selection-box-end={isEndItem}
                            data-selection-item-id={range.itemId}
                            data-selection-fragment={fragmentIndex}
                            style="position:absolute; left:{rect.left}px; top:{rect.top}px; width:{rect.width}px; height:{isPageTitle?'1.5em':rect.height}px; pointer-events:none; --selection-fill:{selectionStyle.fill}; --selection-outline:{selectionStyle.outline}; --selection-edge:{selectionStyle.edge};"
                        ></div>

                        <!-- Markers for start and end positions -->
                        {#if isStartItem && isFirstFragment}
                            <div
                                class="selection-box-marker selection-box-start-marker"
                                style="position:absolute; left:{rect.left - 2}px; top:{rect.top - 2}px; pointer-events:none; background-color:{selectionStyle.markerStart};"
                                title="Selection start position"
                            ></div>
                        {/if}

                        {#if isEndItem && isLastFragment}
                            <div
                                class="selection-box-marker selection-box-end-marker"
                                style="position:absolute; left:{rect.left + rect.width - 4}px; top:{rect.top + rect.height - 4}px; pointer-events:none; background-color:{selectionStyle.markerEnd};"
                                title="Selection end position"
                            ></div>
                        {/if}
                    {/each}
                {/each}
            {:else if singleItemTextRange(sel)}
                <!-- Single item selection: one fragment per visual line -->
                {@const range = singleItemTextRange(sel)!}
                {@const fragments = calculateSelectionPixelFragments(sel.startItemId, range.startOffset, range.endOffset)}
                {@const isPageTitle = sel.startItemId === "page-title"}
                {#each fragments as rect, fragmentIndex (`${selKey}-${fragmentIndex}`)}
                        <!-- The direction marker belongs on the focus end only, not on every wrapped line -->
                        <div
                            class="selection"
                            class:page-title-selection={isPageTitle}
                            class:selection-reversed={sel.isReversed && fragmentIndex === 0}
                            class:selection-forward={!sel.isReversed && fragmentIndex === fragments.length - 1}
                            data-selection-item-id={sel.startItemId}
                            data-selection-fragment={fragmentIndex}
                            style="position:absolute; left:{rect.left}px; top:{rect.top}px; width:{rect.width}px; height:{isPageTitle?'1.5em':rect.height}px; pointer-events:none; --selection-fill:{selectionStyle.fill}; --selection-outline:{selectionStyle.outline}; --selection-edge:{selectionStyle.edge};"
                        ></div>
                {/each}
            {:else}
                <!-- Multi-item selection -->
                {@const itemsInRange = getItemsInRange(sel.startItemId, sel.endItemId)}

                {#if itemsInRange.length > 0}
                    <!-- Which characters are highlighted follows document order, not anchor/focus direction -->
                    {@const normalized = normalizeSelection(sel)}

                    <!-- Text nodes highlight their selected characters; a visual node
                         between the endpoints is drawn as one atomic block (#5024). -->
                    {@const selectionFragments = resolveSelectionFragments(selectionRangeItems(itemsInRange), normalized)}

                    {#each selectionFragments as selectionFragment (selectionFragment.itemId)}
                        {@const itemId = selectionFragment.itemId}
                        {@const isNode = selectionFragment.kind === 'node'}
                        {@const fragments = selectionFragmentRects(selectionFragment)}
                        {@const isPageTitle = itemId === 'page-title'}
                        {#each fragments as rect, fragmentIndex (`${selKey}-${itemId}-${fragmentIndex}`)}
                            <div
                                class="selection selection-multi-item"
                                class:selection-node={isNode}
                                class:page-title-selection={isPageTitle}
                                class:selection-reversed={!isNode && sel.isReversed && itemId === normalized.first.itemId && fragmentIndex === 0}
                                class:selection-forward={!isNode && !sel.isReversed && itemId === normalized.last.itemId && fragmentIndex === fragments.length - 1}
                                data-selection-item-id={itemId}
                                data-selection-fragment={fragmentIndex}
                                data-selection-kind={selectionFragment.kind}
                                style="position:absolute; left:{rect.left}px; top:{rect.top}px; width:{rect.width}px; height:{isPageTitle?'1.5em':rect.height}px; pointer-events:none; --selection-fill:{isNode ? selectionStyle.nodeFill : selectionStyle.fill}; --selection-outline:{selectionStyle.outline}; --selection-edge:{selectionStyle.edge};"
                            ></div>
                        {/each}
                    {/each}
                {/if}
            {/if}
        {/if}
    {/each}
    {/if}

    <!-- Rendering cursor. Keyed on the blink epoch so the caret remounts and the CSS blink restarts "on". -->
    {#each renderedCursors as cursor (cursor.cursorId)}
        {#key `${cursor.cursorId}:${blinkEpoch}`}
            {@const textCaret = measureLocalTextCaret(cursor)}
            {@const cursorPos = (function() {
                try {
                    return textCaret || calculateCursorPixelPosition(cursor.itemId, cursor.offset) || { left: 0, top: 0 };
                } catch (e) {
                    logger.warn('Error calculating cursor position:', e);
                    return { left: 0, top: 0 };
                }
            })()}
            {@const isPageTitle = cursor.itemId === "page-title"}
            {@const isActive = cursor.isActive}
            <!-- Specify only cursor position with style, leave blinking to CSS class -->
            <div
                class="cursor"
                class:active={isActive}
                class:native-composition={store.compositionOwner?.cursorId === cursor.cursorId}
                class:page-title-cursor={isPageTitle}
                data-offset={cursor.offset}
                data-cursor-id={cursor.cursorId}
                data-rendered={true}
                style="
                    position: absolute;
                    left: {cursorPos.left}px;
                    top: {cursorPos.top}px;
                    height: {textCaret?.height ?? (isPageTitle ? '1.5em' : (positionMap[cursor.itemId]?.lineHeight || '1.2em'))};
                    background-color: {cursor.color || presenceStore.users[cursor.userId || '']?.color || '#0078d7'};
                    pointer-events: none;
                "
                title={cursor.userName || ''}
            ></div>
        {/key}
    {/each}

    {#if DEBUG_MODE && localActiveItemId}
        <div class="debug-info">
            Cursor Position: Item {localActiveItemId}
            {#if cursorList.length > 0}
                <br>Offset: {cursorList[0].offset}
            {/if}
        </div>
    {/if}
</div>

<style>
.editor-overlay {
    /* outline: 2px dashed red;  Delete as it is for debugging */
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    pointer-events: none !important;
    z-index: 100;
    /* background-color: rgba(255, 0, 0, 0.1) !important; Delete as it is for debugging */
    will-change: transform;
    /* In test environments, ensure the overlay is always visible */
    opacity: 1 !important;
    visibility: visible !important;
    display: block !important;
}

/*
 * Blink is purely CSS driven and identical in development, production and test builds.
 * Only `opacity` is animated (never `visibility`/`display`) so Playwright's visibility
 * check keeps passing through the "off" phase.
 */
@keyframes cursor-blink {
    0%, 49% {
        opacity: 1;
    }
    50%, 100% {
        opacity: 0;
    }
}

.editor-overlay .cursor.active {
    animation: cursor-blink 1.06s step-end infinite;
}

/* Suppression hook: editor not focused, alias picker open, ... */
.editor-overlay.paused .cursor.active {
    animation: none;
    opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
    .editor-overlay .cursor.active {
        animation: none;
        opacity: 1;
    }
}

.cursor {
    display: block;
    position: absolute;
    width: 2px;
    height: 1.2em;
    background-color: #0078d7;
    pointer-events: none !important;
    will-change: transform;
    z-index: 200;
    box-shadow: 0 0 3px rgba(0, 0, 0, 0.3); /* Improve cursor visibility */
    border-radius: 1px; /* Slightly round corners */
}

.page-title-cursor {
    width: 3px;
}

/* The primary native caret also represents clause navigation during composition. */
.cursor.native-composition {
    visibility: hidden;
}

.cursor.active {
    pointer-events: none !important;
}

.selection {
    position: absolute;
    background-color: var(--selection-fill, rgba(0, 120, 215, 0.25));
    pointer-events: none !important;
    will-change: transform;
    border-radius: 2px;
    box-shadow: 0 0 0 1px var(--selection-outline, rgba(0, 120, 215, 0.1));
    transition: background-color 0.1s ease;
}

.selection-reversed {
    border-left: 2px solid var(--selection-edge, rgba(0, 120, 215, 0.7));
}

.selection-forward {
    border-right: 2px solid var(--selection-edge, rgba(0, 120, 215, 0.7));
}

.page-title-selection {
    background-color: var(--selection-fill, rgba(0, 120, 215, 0.2));
}

/* Emphasize continuity when selecting multiple items */
.selection-multi-item {
    border-left: none;
    border-right: none;
}

/*
 * A visual node selected inside a text-to-text range (#5024). It reads as selected
 * through its edge and a light tint, in the same selection color as the text around
 * it, so the Grid or Calendar underneath stays readable.
 */
.selection-node {
    /* The measured node box is the whole highlight, edge included */
    box-sizing: border-box;
    background-color: var(--selection-fill, rgba(0, 120, 215, 0.12));
    border: 2px solid var(--selection-edge, rgba(0, 120, 215, 0.7));
    border-radius: 6px;
    box-shadow: none;
}

/* Box selection styles */

.selection-box {
    background-color: var(--selection-fill, rgba(0, 120, 215, 0.2));
    border: 1px dashed var(--selection-edge, rgba(0, 120, 215, 0.7));
    box-shadow: 0 0 3px var(--selection-outline, rgba(0, 120, 215, 0.3));
}

/* Box selection pulse animation */
@keyframes box-selection-pulse {
    0% {
        background-color: rgba(0, 120, 215, 0.15);
        border-color: rgba(0, 120, 215, 0.6);
    }
    50% {
        background-color: rgba(0, 120, 215, 0.25);
        border-color: rgba(0, 120, 215, 0.8);
    }
    100% {
        background-color: rgba(0, 120, 215, 0.15);
        border-color: rgba(0, 120, 215, 0.6);
    }
}

/* Start and end position markers for box selection */
.selection-box-marker {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    z-index: 201;
    box-shadow: 0 0 3px rgba(0, 0, 0, 0.5);
}

/* Start position marker */
.selection-box-start-marker {
    background-color: #0078d7;
    border: 1px solid white;
    animation: marker-pulse 2s infinite ease-in-out;
}

/* End position marker */
.selection-box-end-marker {
    background-color: #ff4081;
    border: 1px solid white;
    animation: marker-pulse 2s infinite ease-in-out reverse;
}

/* Marker pulse animation */
@keyframes marker-pulse {
    0% {
        transform: scale(0.8);
        opacity: 0.7;
    }
    50% {
        transform: scale(1.2);
        opacity: 1;
    }
    100% {
        transform: scale(0.8);
        opacity: 0.7;
    }
}

/* Styles for the first and last lines of box selection */
.selection-box-first {
    border-top: 2px solid rgba(0, 120, 215, 0.9);
}

.selection-box-last {
    border-bottom: 2px solid rgba(0, 120, 215, 0.9);
}

/* Styles for the start and end items of box selection */
.selection-box-start {
    border-left: 2px solid rgba(0, 120, 215, 0.9);
}

.selection-box-end {
    border-right: 2px solid rgba(0, 120, 215, 0.9);
}

/* Styles when box selection is updating */
:global(.selection-box-updating) {
    animation: box-selection-update 0.3s ease-out;
}

@keyframes box-selection-update {
    0% {
        background-color: rgba(0, 120, 215, 0.4);
        border-color: rgba(0, 120, 215, 1);
    }
    100% {
        background-color: rgba(0, 120, 215, 0.2);
        border-color: rgba(0, 120, 215, 0.7);
    }
}

.debug-info {
    position: fixed;
    bottom: 10px;
    right: 10px;
    background-color: rgba(0, 0, 0, 0.7);
    color: white;
    padding: 5px 10px;
    border-radius: 4px;
    font-size: 12px;
    z-index: 1000;
    pointer-events: none !important;
}

.clipboard-textarea {
    position: absolute;
    left: -9999px;
    width: 1px;
    height: 1px;
    opacity: 0;
}

.debug-button {
    position: fixed;
    bottom: 10px;
    left: 10px;
    width: 30px;
    height: 30px;
    background-color: #333;
    color: #fff;
    border: none;
    border-radius: 50%;
    font-weight: bold;
    cursor: pointer;
    opacity: 0.5;
    transition: opacity 0.2s, background-color 0.2s;
    z-index: 1000;
    pointer-events: auto !important;
}

.debug-button:hover {
    opacity: 0.8;
}

.debug-button.active {
    background-color: #f00;
    opacity: 0.8;
}

/* Force overlay visibility in test environments */
:global(.test-environment) .editor-overlay {
    opacity: 1 !important;
    visibility: visible !important;
    display: block !important;
}
</style>
