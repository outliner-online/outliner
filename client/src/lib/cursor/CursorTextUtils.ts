import { DIAGRAM_SOURCE_SELECTOR, sourceVisualLines } from "../../services/diagram/diagramSourceDom";
import { escapeId } from "../../utils/domUtils";
import { getLogger } from "../logger";

const logger = getLogger("CursorTextUtils");

export interface VisualLineSegment {
    startOffset: number;
    endOffset: number;
    y: number;
}

export interface VisualCaretPosition {
    offset: number;
    x: number;
    y: number;
}

export interface VisualCaretLine extends VisualLineSegment {
    carets: VisualCaretPosition[];
}

export interface VisualLineInfo {
    lineIndex: number;
    lineStartOffset: number;
    lineEndOffset: number;
    totalLines: number;
    lines: VisualLineSegment[];
}

function textBoundaryAtOffset(root: HTMLElement, requestedOffset: number): { node: Text; offset: number; } | undefined {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let remaining = Math.max(0, requestedOffset);
    let last: Text | undefined;
    while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        const length = node.data.length;
        if (remaining <= length) return { node, offset: remaining };
        remaining -= length;
        last = node;
    }
    return last ? { node: last, offset: last.data.length } : undefined;
}

/**
 * Measure every legal UTF-16 caret position in the rendered ordinary Text DOM.
 * Coordinates are viewport coordinates, so rows with different indentation share
 * one coordinate space. Nested formatting nodes are deliberately traversed rather
 * than treating the first direct text node as the entire model string.
 */
export function getVisualCaretLines(itemId: string): VisualCaretLine[] | null {
    if (typeof document === "undefined") return null;
    const itemElement = document.querySelector(`[data-item-id="${escapeId(itemId)}"]`);
    const textElement = itemElement?.querySelector(".item-text") as HTMLElement | null;
    if (!textElement) return null;

    const textLength = textElement.textContent?.length ?? 0;
    if (textLength === 0) {
        const rect = textElement.getBoundingClientRect();
        return [{ startOffset: 0, endOffset: 0, y: rect.top, carets: [{ offset: 0, x: rect.left, y: rect.top }] }];
    }

    try {
        const style = getComputedStyle(textElement);
        const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2;
        // Font fallback can give Latin and Japanese ranges different glyph-box
        // heights on the same row. Normalize their half-leading before grouping
        // rows, rather than treating the glyph-box top as the visual line top.
        const lineTop = (rect: DOMRect) => rect.top + (rect.height - lineHeight) / 2;
        const carets: VisualCaretPosition[] = [];
        for (let offset = 0; offset <= textLength; offset += 1) {
            const boundary = textBoundaryAtOffset(textElement, offset);
            if (!boundary) return null;
            const range = document.createRange();
            range.setStart(boundary.node, boundary.offset);
            range.collapse(true);
            let rect = range.getBoundingClientRect();

            // Some engines expose no rectangle for a collapsed range at a node
            // boundary. A one-character range supplies the same legal caret edge.
            // Firefox may return a zero-width collapsed rectangle with a
            // non-zero height but no authoritative horizontal edge. Resolve
            // every zero-width caret from an adjacent character rectangle so
            // retained-X traversal agrees across engines.
            if (rect.width === 0) {
                const probe = document.createRange();
                if (boundary.offset < boundary.node.data.length) {
                    probe.setStart(boundary.node, boundary.offset);
                    probe.setEnd(boundary.node, boundary.offset + 1);
                    rect = probe.getBoundingClientRect();
                } else if (boundary.offset > 0) {
                    probe.setStart(boundary.node, boundary.offset - 1);
                    probe.setEnd(boundary.node, boundary.offset);
                    const previous = probe.getBoundingClientRect();
                    carets.push({ offset, x: previous.right, y: lineTop(previous) });
                    continue;
                }
            }
            carets.push({ offset, x: rect.left, y: lineTop(rect) });
        }

        const lines: VisualCaretLine[] = [];
        for (const caret of carets) {
            const line = lines.find(candidate => Math.abs(candidate.y - caret.y) <= 2);
            if (line) {
                line.endOffset = caret.offset;
                line.carets.push(caret);
            } else {
                lines.push({
                    startOffset: caret.offset,
                    endOffset: caret.offset,
                    y: caret.y,
                    carets: [caret],
                });
            }
        }
        return lines.length > 0 ? lines : null;
    } catch (error) {
        logger.error({ error }, "Error measuring visual caret positions:");
        return null;
    }
}

/** Resolve the legal caret nearest a retained pixel X; ties prefer the smaller offset. */
export function nearestVisualCaret(
    carets: readonly VisualCaretPosition[],
    goalX: number,
): VisualCaretPosition | undefined {
    return carets.reduce<VisualCaretPosition | undefined>((best, candidate) => {
        if (!best) return candidate;
        const distance = Math.abs(candidate.x - goalX);
        const bestDistance = Math.abs(best.x - goalX);
        return distance < bestDistance || (distance === bestDistance && candidate.offset < best.offset)
            ? candidate
            : best;
    }, undefined);
}

/**
 * Count the number of logical lines in a text block.
 */
export function countLines(text: string): number {
    return text.split("\n").length;
}

/**
 * Return the offset of the first character on the given line.
 * The behaviour intentionally matches the legacy Cursor implementation
 * which keeps iterating even when lineIndex exceeds the line count.
 */
export function getLineStartOffset(text: string, lineIndex: number): number {
    const lines = text.split("\n");
    let offset = 0;
    for (let i = 0; i < lineIndex; i++) {
        if (i < lines.length) {
            offset += lines[i].length + 1; // include newline
        }
    }
    return offset;
}

/**
 * Return the offset just after the last character on the given line.
 */
export function getLineEndOffset(text: string, lineIndex: number): number {
    const lines = text.split("\n");
    if (lineIndex >= lines.length) {
        return text.length;
    }

    let offset = 0;
    for (let i = 0; i < lineIndex; i++) {
        offset += lines[i].length + 1; // include newline
    }
    return offset + lines[lineIndex].length;
}

/**
 * Resolve the logical line index for the provided offset.
 */
export function getCurrentLineIndex(text: string, offset: number): number {
    if (!text) return 0;

    const lines = text.split("\n");
    if (offset >= text.length) {
        return lines.length - 1;
    }

    let currentOffset = 0;
    for (let i = 0; i < lines.length; i++) {
        const lineLength = lines[i].length;
        if (offset < currentOffset + lineLength) {
            return i;
        }

        currentOffset += lineLength;
        if (i < lines.length - 1) {
            currentOffset += 1; // newline
        }

        if (offset === currentOffset && i < lines.length - 1) {
            return i + 1;
        }
    }

    return lines.length - 1;
}

/**
 * Normalize an item's `text` field (which may be a plain string or a
 * Yjs/SharedTree text-like object exposing `toString()`) into a plain string.
 * Mirrors the legacy `Cursor.getTargetText` behaviour exactly.
 */
export function resolveItemText(target: { text?: unknown; } | undefined): string {
    const raw = target?.text;
    if (typeof raw === "string") return raw;
    if (raw && typeof (raw as { toString?: () => string; }).toString === "function") {
        try {
            return (raw as { toString?: () => string; }).toString?.() || "";
        } catch (_e) {
            logger.error(_e);
        }
    }
    return raw == null ? "" : String(raw);
}

/**
 * Convert an offset into a zero-based column value.
 */
export function getCurrentColumn(text: string, offset: number): number {
    const lineIndex = getCurrentLineIndex(text, offset);
    return offset - getLineStartOffset(text, lineIndex);
}

/**
 * Inspect the DOM and return visual line information for the item.
 */
export function getVisualLineInfo(itemId: string, offset: number): VisualLineInfo | null {
    if (typeof window === "undefined") return null;

    const itemElement = document.querySelector(`[data-item-id="${itemId}"]`);
    if (!itemElement) return null;

    // A Diagram occurrence showing its source measures the rendered source view,
    // in canonical offsets (#5311). Only the occurrence's own view counts, not a
    // descendant item's.
    const sourceView = itemElement.querySelector(DIAGRAM_SOURCE_SELECTOR);
    if (sourceView && sourceView.closest("[data-item-id]") === itemElement) {
        const lines = sourceVisualLines(sourceView);
        let lineIndex = lines.findIndex(line => offset >= line.startOffset && offset <= line.endOffset);
        if (lineIndex === -1) lineIndex = lines.length - 1;
        return {
            lineIndex,
            lineStartOffset: lines[lineIndex].startOffset,
            lineEndOffset: lines[lineIndex].endOffset,
            totalLines: lines.length,
            lines,
        };
    }

    const textElement = itemElement.querySelector(".item-text") as HTMLElement | null;
    if (!textElement) return null;

    const text = textElement.textContent ?? "";
    if (text.length === 0) {
        return {
            lineIndex: 0,
            lineStartOffset: 0,
            lineEndOffset: 0,
            totalLines: 1,
            lines: [{ startOffset: 0, endOffset: 0, y: 0 }],
        };
    }

    const textNode = Array.from(textElement.childNodes).find(node => node.nodeType === Node.TEXT_NODE) as
        | Text
        | undefined;
    if (!textNode) return null;

    try {
        const segments: VisualLineSegment[] = [];
        let currentLineY: number | null = null;
        let currentLineStart = 0;

        const maxOffset = textNode.textContent?.length ?? text.length;

        for (let i = 0; i <= text.length; i += 1) {
            const actualOffset = Math.min(i, text.length);
            const range = document.createRange();
            const safeOffset = Math.min(actualOffset, maxOffset);
            range.setStart(textNode, safeOffset);
            range.setEnd(textNode, safeOffset);

            const rect = range.getBoundingClientRect();
            const y = Math.round(rect.top);

            if (currentLineY === null) {
                currentLineY = y;
            } else if (Math.abs(y - currentLineY) > 2) {
                segments.push({
                    startOffset: currentLineStart,
                    endOffset: Math.max(currentLineStart, actualOffset - 1),
                    y: currentLineY,
                });
                currentLineStart = actualOffset;
                currentLineY = y;
            }
        }

        if (currentLineY !== null) {
            segments.push({ startOffset: currentLineStart, endOffset: text.length, y: currentLineY });
        }

        if (segments.length === 0) {
            segments.push({
                startOffset: 0,
                endOffset: text.length,
                y: textElement.getBoundingClientRect().top,
            });
        }

        let currentLineIndex = 0;
        for (let i = 0; i < segments.length; i++) {
            const segment = segments[i];
            if (offset >= segment.startOffset && offset <= segment.endOffset) {
                currentLineIndex = i;
                break;
            }
        }

        if (currentLineIndex >= segments.length) {
            currentLineIndex = segments.length - 1;
        }

        const currentLine = segments[currentLineIndex];
        return {
            lineIndex: currentLineIndex,
            lineStartOffset: currentLine.startOffset,
            lineEndOffset: currentLine.endOffset,
            totalLines: segments.length,
            lines: segments,
        };
    } catch (error) {
        logger.error({ error }, "Error getting visual line info:");
        return null;
    }
}

/**
 * Return the offset range for a specific visual line.
 */
export function getVisualLineOffsetRange(
    itemId: string,
    lineIndex: number,
): { startOffset: number; endOffset: number; } | null {
    const visualInfo = getVisualLineInfo(itemId, 0);
    if (!visualInfo || lineIndex < 0 || lineIndex >= visualInfo.totalLines) {
        return null;
    }

    const { startOffset, endOffset } = visualInfo.lines[lineIndex];
    return { startOffset, endOffset };
}
