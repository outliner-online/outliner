import { describe, expect, it } from "vitest";
import { ScrapboxFormatter } from "../utils/ScrapboxFormatter";
import { maskCompositionGlyphs } from "./compositionTextareaLayout";

describe("native preedit glyph projection", () => {
    it.each([
        { text: "前 [*日本語] 後", start: 3, length: 5 },
        { text: "前 [日本語 https://example.com] 後", start: 3, length: 12 },
        { text: "前 [*😀か\u3099日本] 後", start: 4, length: 6 },
    ])("preserves all raw text while masking a range across formatted nodes: $text", ({ text, start, length }) => {
        const html = ScrapboxFormatter.formatWithControlChars(text, "前");
        const container = document.createElement("div");
        container.innerHTML = maskCompositionGlyphs(html, start, length);
        expect(container.textContent).toBe(text);
        expect([...container.querySelectorAll(".native-preedit-glyph")].map(node => node.textContent).join(""))
            .toBe(text.slice(start, start + length));
        expect(container.querySelector(".control-char")).not.toBeNull();
        expect(container.innerHTML).toContain("search-highlight");
    });

    it("leaves idle and empty preedit formatting unchanged", () => {
        const html = ScrapboxFormatter.formatWithControlChars("[*日本語]", "日本");
        expect(maskCompositionGlyphs(html, 2, 0)).toBe(html);
    });
});
