// Read-only production geometry. Only the separate reference fixture's measuring div
// is populated; the application receiver, value, selection and styles are never changed.
(() => {
    const properties = [
        "fontFamily",
        "fontSize",
        "fontWeight",
        "fontStyle",
        "fontStretch",
        "letterSpacing",
        "wordSpacing",
        "lineHeight",
        "whiteSpace",
        "wordBreak",
        "overflowWrap",
        "lineBreak",
        "tabSize",
        "textIndent",
    ];
    const screenRect = r => ({
        left: (window.__nativeImeProbe.origin?.x ?? mozInnerScreenX) + r.left,
        top: (window.__nativeImeProbe.origin?.y ?? mozInnerScreenY) + r.top,
        right: (window.__nativeImeProbe.origin?.x ?? mozInnerScreenX) + r.right,
        bottom: (window.__nativeImeProbe.origin?.y ?? mozInnerScreenY) + r.bottom,
    });
    const typography = element => {
        const computed = getComputedStyle(element);
        return Object.fromEntries(properties.map(property => [property, computed[property]]));
    };
    function rectangles(element, start, end) {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT), nodes = [];
        for (let node; (node = walker.nextNode());) nodes.push(node);
        const point = offset => {
            let remaining = offset;
            for (const node of nodes) {
                if (remaining <= node.length) return [node, remaining];
                remaining -= node.length;
            }
            throw Error("Requested native composition is not present in the layout text");
        };
        const range = document.createRange();
        range.setStart(...point(start));
        range.setEnd(...point(end));
        const lines = [];
        for (const rect of [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)) {
            const current = screenRect(rect), previous = lines.at(-1);
            if (
                previous && Math.abs(previous.top - current.top) < 0.5
                && Math.abs(previous.bottom - current.bottom) < 0.5
            ) {
                previous.left = Math.min(previous.left, current.left);
                previous.right = Math.max(previous.right, current.right);
            } else lines.push(current);
        }
        if (!lines.length) throw Error("No composing glyph rectangles were rendered");
        return lines;
    }
    function measure(element, start, length, segment, region = element.getBoundingClientRect()) {
        const text = element.textContent;
        // Native observation offsets are code points; DOM Range offsets are UTF-16.
        const composition = text.slice(start, start + length);
        const from = start + [...composition].slice(0, segment.start).join("").length;
        const to = start + [...composition].slice(0, segment.end).join("").length;
        let offset = start;
        const glyphRects = [];
        for (const glyph of composition) {
            glyphRects.push(...rectangles(element, offset, offset + glyph.length));
            offset += glyph.length;
        }
        return {
            glyphRects,
            rects: rectangles(element, start, start + length),
            segmentRects: rectangles(element, from, to),
            region: screenRect(region),
            viewport: {
                left: window.__nativeImeProbe.origin?.x ?? mozInnerScreenX,
                top: window.__nativeImeProbe.origin?.y ?? mozInnerScreenY,
                right: (window.__nativeImeProbe.origin?.x ?? mozInnerScreenX) + innerWidth,
                bottom: (window.__nativeImeProbe.origin?.y ?? mozInnerScreenY) + innerHeight,
            },
            text,
            font: typography(element),
        };
    }
    window.__nativeImeLayout = { properties, typography, rectangles, measure, screenRect };
})();
