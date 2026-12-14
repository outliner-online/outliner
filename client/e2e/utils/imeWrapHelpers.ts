import { expect, type Page } from "@playwright/test";
import { CursorValidator } from "./cursorValidation";

/** Read production geometry without moving, restyling, or replacing the input. */
export const readWrappedComposition = (page: Page, itemId: string) =>
    page.evaluate(id => {
        const input = document.querySelector("textarea.global-textarea") as HTMLTextAreaElement;
        const text = document.querySelector(`.outliner-item[data-item-id="${id}"] .item-text`) as HTMLElement;
        const nativeStyle = getComputedStyle(input), textStyle = getComputedStyle(text);
        const native = input.getBoundingClientRect(), body = text.getBoundingClientRect();
        const metrics = ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing"] as const;
        const rows: { top: number; left: number; right: number; start: number; end: number; height: number; }[] = [];
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
        const clip = nativeStyle.clipPath.match(/^path\("(.*)"\)$/)?.[1];
        const clipPath = clip ? new Path2D(clip) : undefined;
        const context = document.createElement("canvas").getContext("2d")!;
        let node: Node | null, offset = 0, preeditGlyphs = 0, clippedPreeditGlyphs = 0;
        while ((node = walker.nextNode())) {
            for (let i = 0; i < (node.textContent?.length ?? 0); i++) {
                const range = document.createRange();
                range.setStart(node, i);
                range.setEnd(node, i + 1);
                const rect = range.getBoundingClientRect();
                if (node.parentElement?.closest(".native-preedit-glyph")) {
                    preeditGlyphs++;
                    const points = [
                        [rect.left + 1, rect.top + 1],
                        [rect.right - 1, rect.top + 1],
                        [rect.left + 1, rect.bottom - 1],
                        [rect.right - 1, rect.bottom - 1],
                    ];
                    if (
                        !clipPath
                        || points.some(([x, y]) => !context.isPointInPath(clipPath, x - native.left, y - native.top))
                    ) {
                        clippedPreeditGlyphs++;
                    }
                }
                if (rect.height) {
                    let row = rows.find(value => Math.abs(value.top - rect.top) < 1);
                    if (!row) {
                        row = {
                            top: rect.top,
                            left: rect.left,
                            right: rect.right,
                            start: offset,
                            end: offset,
                            height: rect.height,
                        };
                        rows.push(row);
                    }
                    row.left = Math.min(row.left, rect.left);
                    row.right = Math.max(row.right, rect.right);
                    row.end = offset + 1;
                }
                offset++;
            }
        }
        return {
            wrap: input.wrap,
            value: input.value,
            selection: [input.selectionStart, input.selectionEnd],
            focused: document.activeElement === input,
            native: { left: native.left, top: native.top, width: native.width, height: native.height },
            body: { left: body.left, top: body.top, right: body.right, width: body.width, height: body.height },
            nativeMetrics: metrics.map(key => nativeStyle[key]),
            bodyMetrics: metrics.map(key => textStyle[key]),
            color: nativeStyle.color,
            fill: nativeStyle.getPropertyValue("-webkit-text-fill-color"),
            opacity: Number(nativeStyle.opacity),
            visibility: nativeStyle.visibility,
            preeditGlyphs,
            clippedPreeditGlyphs,
            padding: [nativeStyle.paddingLeft, nativeStyle.paddingRight, nativeStyle.paddingTop,
                nativeStyle.paddingBottom],
            scroll: {
                left: input.scrollLeft,
                top: input.scrollTop,
                width: input.scrollWidth,
                height: input.scrollHeight,
            },
            clientWidth: input.clientWidth,
            rowHeight: parseFloat(nativeStyle.lineHeight),
            documentWidth: document.documentElement.scrollWidth,
            viewportWidth: document.documentElement.clientWidth,
            viewportHeight: innerHeight,
            rows,
        };
    }, itemId);

export function expectWrappedComposition(layout: Awaited<ReturnType<typeof readWrappedComposition>>) {
    expect(layout.wrap).toBe("soft");
    expect(layout.focused).toBe(true);
    expect(layout.nativeMetrics).toEqual(layout.bodyMetrics);
    expect(layout.padding).toEqual(["0px", "0px", "0px", "0px"]);
    expect(Math.abs(layout.native.left - layout.body.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.native.top - layout.body.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(layout.native.width - layout.body.width)).toBeLessThanOrEqual(1);
    expect(layout.scroll.left).toBe(0);
    expect(layout.scroll.top).toBe(0);
    expect(layout.scroll.width).toBeLessThanOrEqual(layout.clientWidth + 1);
    expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(layout.opacity).toBeGreaterThan(0);
    expect(layout.visibility).toBe("visible");
    expect(layout.preeditGlyphs).toBeGreaterThan(0);
    expect(layout.clippedPreeditGlyphs).toBe(0);
    expect(layout.color).not.toMatch(/transparent|rgba\([^)]*,\s*0\)/);
    expect(layout.fill).not.toMatch(/transparent|rgba\([^)]*,\s*0\)/);
}

/** Verify that logical cursor instances and their rendered overlay records agree. */
export async function localCursors(page: Page) {
    const state = await CursorValidator.getCursorData(page);
    const local = (cursors: any[]) =>
        cursors
            .filter(cursor => (cursor.userId || "local") === "local")
            .map(cursor => ({ itemId: cursor.itemId as string, offset: cursor.offset as number }))
            .sort((a, b) => a.itemId.localeCompare(b.itemId) || a.offset - b.offset);
    const overlays = local(state.cursors);
    expect(local(state.cursorInstances), "logical cursor instances match their overlays").toEqual(overlays);
    return overlays;
}

/** Independently locate the native selection in the uniformly rendered item text. */
export const nativeSelectionGeometry = (page: Page) =>
    page.evaluate(() => {
        const input = document.querySelector("textarea.global-textarea") as HTMLTextAreaElement;
        const owner = (globalThis as any).editorOverlayStore.compositionOwner;
        const text = document.querySelector('.outliner-item[data-item-id="' + owner.itemId + '"] .item-text')!;
        const offset = input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
        let node: Node | null, remaining = offset;
        const range = document.createRange();
        while ((node = walker.nextNode())) {
            const length = node.textContent?.length ?? 0;
            if (remaining < length || (remaining === length && offset === input.value.length)) {
                range.setStart(node, remaining);
                // At a soft-wrap boundary the native caret uses the following glyph's row.
                if (remaining < length) range.setEnd(node, remaining + 1);
                else range.collapse(true);
                break;
            }
            remaining -= length;
        }
        const caret = range.getBoundingClientRect();
        const headerHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--toolbar-height"))
            || 0;
        const mobile = document.querySelector('[data-testid="mobile-action-toolbar"]')?.getBoundingClientRect();
        const bottom = mobile && mobile.height > 0 ? Math.min(innerHeight, mobile.top) : innerHeight;
        return {
            offset,
            top: caret.top,
            bottom: caret.bottom,
            left: caret.left,
            visibleTop: headerHeight,
            visibleBottom: bottom,
        };
    });
