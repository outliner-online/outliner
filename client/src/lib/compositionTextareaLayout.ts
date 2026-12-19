/** Viewport coordinates of the native selection's focus line. */
export interface CompositionCaretGeometry {
    left: number;
    top: number;
    height: number;
    offset: number;
}

// Both the native surface and its measurement mirror use the displayed raw
// text's layout. Syntax/search colors outside preedit remain in the item.
const TEXT_LAYOUT_PROPERTIES = [
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "font-stretch",
    "font-variant",
    "font-kerning",
    "font-feature-settings",
    "font-variation-settings",
    "line-height",
    "letter-spacing",
    "word-spacing",
    "white-space",
    "word-break",
    "overflow-wrap",
    "text-align",
    "text-indent",
    "text-transform",
    "tab-size",
    "direction",
] as const;

function setStyle(element: HTMLElement, property: string, value: string, priority = ""): void {
    if (
        element.style.getPropertyValue(property) !== value
        || element.style.getPropertyPriority(property) !== priority
    ) {
        element.style.setProperty(property, value, priority);
    }
}

/** Restore temporary Text layout before the native bridge is reused elsewhere. */
export function preserveCompositionTextareaStyle(textarea: HTMLTextAreaElement): () => void {
    const saved = [...TEXT_LAYOUT_PROPERTIES, "color", "caret-color", "clip-path"].map(property => ({
        property,
        value: textarea.style.getPropertyValue(property),
        priority: textarea.style.getPropertyPriority(property),
    }));
    return () => {
        for (const { property, value, priority } of saved) {
            if (value) setStyle(textarea, property, value, priority);
            else textarea.style.removeProperty(property);
        }
    };
}

/**
 * Hide only the glyphs painted by the native preedit, preserving the formatter's
 * existing elements, colors and UTF-16 text order. This detached tree is never
 * mounted: Svelte remains the sole owner of the item's live markup.
 */
export function maskCompositionGlyphs(html: string, start: number, length: number): string {
    if (length <= 0 || typeof document === "undefined") return html;
    const template = document.createElement("template");
    template.innerHTML = html;
    const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) nodes.push(node as Text);
    let offset = 0;
    const end = start + length;
    for (const textNode of nodes) {
        const value = textNode.data;
        const from = Math.max(0, start - offset);
        const to = Math.min(value.length, end - offset);
        offset += value.length;
        if (to <= from) continue;
        const fragment = document.createDocumentFragment();
        if (from > 0) fragment.append(value.slice(0, from));
        const masked = document.createElement("span");
        masked.className = "native-preedit-glyph";
        masked.textContent = value.slice(from, to);
        fragment.append(masked);
        if (to < value.length) fragment.append(value.slice(to));
        textNode.replaceWith(fragment);
    }
    return template.innerHTML;
}

/** Set native caret metrics before the OS asks for its first prediction anchor. */
export function alignTextSurface(textarea: HTMLTextAreaElement, textElement: HTMLElement, mirror?: HTMLElement) {
    const textRect = textElement.getBoundingClientRect();
    if (!Number.isFinite(textRect.width) || textRect.width <= 0) return undefined;

    const style = getComputedStyle(textElement);
    for (const property of TEXT_LAYOUT_PROPERTIES) {
        const value = style.getPropertyValue(property);
        setStyle(textarea, property, value);
        if (mirror) setStyle(mirror, property, value);
    }
    setStyle(textarea, "color", style.color);
    setStyle(textarea, "caret-color", style.color);
    setStyle(textarea, "width", `${textRect.width}px`);
    if (mirror) setStyle(mirror, "width", `${textRect.width}px`);
    setStyle(textarea, "left", `${textRect.left + window.scrollX}px`, "important");
    setStyle(textarea, "top", `${textRect.top + window.scrollY}px`, "important");

    if (!mirror) {
        setStyle(textarea, "height", `${textRect.height}px`);
        textarea.scrollLeft = textarea.scrollTop = 0;
    }
    return textRect;
}

/**
 * Align the persistent textarea with the primary item's full raw-text region.
 * Native value, selection, composition and clause paint remain browser-owned.
 *
 * Multiple carets in one item can provisionally change the model more than once;
 * measurements therefore use the native primary value, not the canonical model.
 */
export function layoutCompositionTextarea(
    textarea: HTMLTextAreaElement,
    textElement: HTMLElement,
    mirror: HTMLElement,
    compositionStart: number,
    compositionLength: number,
): CompositionCaretGeometry | undefined {
    if (!textarea.isConnected || !textElement.isConnected || !mirror.isConnected) return undefined;
    const textRect = alignTextSurface(textarea, textElement, mirror);
    if (!textRect) return undefined;
    const style = getComputedStyle(textElement);

    // Preserve the final empty line when the native value ends in a newline.
    // The sentinel belongs only to this measurement surface.
    const measuredText = `${textarea.value}\u200b`;
    // Svelte owns this mirror text. Wait for its render rather than measuring a
    // stale value or mutating live markup underneath the component.
    if (mirror.textContent !== measuredText) return undefined;
    const mirrorRect = mirror.getBoundingClientRect();
    const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2;
    setStyle(textarea, "height", `${Math.max(mirrorRect.height, lineHeight)}px`);
    textarea.scrollLeft = 0;
    textarea.scrollTop = 0;

    const clamp = (offset: number) => Math.max(0, Math.min(textarea.value.length, offset));
    const offset = clamp(textarea.selectionDirection === "backward" ? textarea.selectionStart : textarea.selectionEnd);
    const node = mirror.firstChild;
    if (!node) return undefined;
    const caretRange = document.createRange();
    caretRange.setStart(node, offset);
    caretRange.collapse(true);
    const caretRects = [...caretRange.getClientRects()];
    let caretRect = caretRects[0] ?? caretRange.getBoundingClientRect();
    // At an internal soft-wrap boundary, a DOM Range exposes both the previous
    // line end and the next line start. The native LTR textarea places its caret
    // downstream (also after ArrowLeft/ArrowRight). A value's actual end keeps
    // its existing affinity; the measurement-only sentinel is not input text.
    if (offset < textarea.value.length && caretRects.length > 1) {
        const downstream = caretRects.at(-1)!;
        if (downstream.top > caretRect.top) caretRect = downstream;
    }
    if (!caretRect || caretRect.height <= 0) return undefined;

    const preeditRange = document.createRange();
    preeditRange.setStart(node, clamp(compositionStart));
    preeditRange.setEnd(node, clamp(compositionStart + compositionLength));
    const paintRects = [...preeditRange.getClientRects(), caretRect];
    // Clip paint, not layout. Native clause backgrounds/foreground/underlines are
    // shown together, with enough room around each line for the actual caret.
    const path = paintRects.map(rect => {
        const x = rect.left - mirrorRect.left - 2;
        const y = rect.top - mirrorRect.top - (lineHeight - rect.height) / 2 - 2;
        const right = rect.right - mirrorRect.left + 2;
        const bottom = y + lineHeight + 4;
        return `M ${x} ${y} H ${right} V ${bottom} H ${x} Z`;
    }).join(" ");
    setStyle(textarea, "clip-path", `path("${path}")`);

    return {
        left: textRect.left + caretRect.left - mirrorRect.left,
        top: textRect.top + caretRect.top - mirrorRect.top - (lineHeight - caretRect.height) / 2,
        height: lineHeight,
        offset,
    };
}
