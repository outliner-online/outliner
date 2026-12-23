import { expect, it } from "vitest";
import { findMatches } from "../lib/search";
import { ScrapboxFormatter } from "./ScrapboxFormatter";

it.each([
    "Orbit & Orbit",
    "😀 [[Orbit]] & [/ Orbit]",
    "[x] [[Orbit]] Orbit",
    "&lt; Orbit Orbit",
    "[[Orbit [/ Orbit]]]",
    "[[Orbit]]\nOrbit",
    "<u>Orbit</u> Orbit",
])(
    "tracks source ranges without changing formatted text or generic highlights in %s",
    text => {
        const ranges = findMatches(text, "Orbit");
        expect(ranges).toHaveLength(2);
        for (const render of [
            (source: string) => ScrapboxFormatter.formatToHtml(source),
            (source: string) => ScrapboxFormatter.formatWithControlChars(source),
        ]) {
            const html = render(text);
            const generic = ScrapboxFormatter.applySearchHighlight(html, "Orbit");
            for (const [index, range] of ranges.entries()) {
                const marked = ScrapboxFormatter.applySearchHighlight(html, "Orbit", {}, { text, range });
                expect(marked.replace(' aria-current="true"', "")).toBe(generic);
                const container = document.createElement("div");
                container.innerHTML = marked;
                const hits = Array.from(container.querySelectorAll(".search-highlight"));
                expect(hits.map(hit => hit.textContent)).toEqual(["Orbit", "Orbit"]);
                expect(hits.map(hit => hit.hasAttribute("aria-current"))).toEqual([index === 0, index === 1]);
            }
        }
    },
);

it("only marks the visible label when a hidden URL contains the same match", () => {
    const text = "[https://example.com/Orbit Orbit]";
    const ranges = findMatches(text, "Orbit");
    expect(ranges).toEqual([{ index: 21, length: 5 }, { index: 27, length: 5 }]);
    const html = ScrapboxFormatter.formatToHtml(text);
    const generic = ScrapboxFormatter.applySearchHighlight(html, "Orbit");
    expect(generic).toContain('><span class="search-highlight">Orbit</span></a>');
    const render = (index: number) =>
        ScrapboxFormatter.applySearchHighlight(html, "Orbit", {}, { text, range: ranges[index] });
    expect(render(0)).toBe(generic);
    expect(render(1)).toBe(generic.replace('class="search-highlight"', 'class="search-highlight" aria-current="true"'));
    expect(render(0)).toBe(generic);
});

it.each(["https://two.example", "https://one.example"])(
    "tracks both visible scheme hits after formatted text, including repeated links: %s",
    second => {
        const text = "[[Links]] https://one.example " + second;
        const html = ScrapboxFormatter.formatToHtml(text);
        const ranges = findMatches(text, "ttps");
        expect(ranges).toEqual([{ index: 11, length: 4 }, { index: 31, length: 4 }]);
        const generic = ScrapboxFormatter.applySearchHighlight(html, "ttps");
        for (const index of [0, 1, 0]) {
            const marked = ScrapboxFormatter.applySearchHighlight(html, "ttps", {}, { text, range: ranges[index] });
            expect(marked.replace(' aria-current="true"', "")).toBe(generic);
            const container = document.createElement("div");
            container.innerHTML = marked;
            const hits = Array.from(container.querySelectorAll("a .search-highlight"));
            expect(hits.map(hit => hit.textContent)).toEqual(["ttps", "ttps"]);
            expect(hits.map(hit => hit.hasAttribute("aria-current"))).toEqual([index === 0, index === 1]);
        }
    },
);
