import "../utils/registerAfterEachSnapshot";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { CursorValidator } from "../utils/cursorValidation";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();

const wrapped = "The caret follows the rendered line when this ordinary outline item wraps. ".repeat(8).trim();
const caretSelector = ".editor-overlay .cursor.active";

test.use({ viewport: { width: 700, height: 900 } });

test.beforeEach(async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["abc", "", wrapped]);
});

async function openText(page: Page, index: number, value: string) {
    const id = await TestHelpers.getItemIdByIndex(page, index);
    expect(id).toBeTruthy();
    const text = page.locator(`.outliner-item[data-item-id="${id}"] .item-text`);
    await expect(text).toHaveText(value);
    // Start inside the first line even when the text block spans several lines.
    await text.click({ position: { x: 1, y: 5 } });
    await expect(page.locator(".global-textarea")).toBeFocused();
    await expect(page.locator(caretSelector)).toBeVisible();
    return { id, text };
}

function measure(text: Locator, offset: number) {
    return text.evaluate((element, { offset, caretSelector }) => {
        const caret = document.querySelector<HTMLElement>(caretSelector)!;
        const overlay = caret.offsetParent!;
        const textBox = element.getBoundingClientRect();
        const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
        const layoutRange = document.createRange();
        const contents = element.textContent ?? "";
        let range: DOMRect | undefined;
        if (contents.length) {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            let remaining = offset;
            while (walker.nextNode()) {
                const node = walker.currentNode as Text;
                if (remaining <= node.length && node.length > 0) {
                    layoutRange.setStart(node, remaining);
                    layoutRange.collapse(true);
                    range = layoutRange.getBoundingClientRect();
                    break;
                }
                remaining -= node.length;
            }
            if (!range) {
                throw new Error("Expected a rendered text position");
            }
        }
        // The editable inline-block starts at its first line's top. Use the
        // glyph center only to identify the row, then use the block's line grid.
        const row = range ? Math.floor((range.top + range.height / 2 - textBox.top) / lineHeight) : 0;
        const lineTop = textBox.top + row * lineHeight;
        const bar = caret.getBoundingClientRect();
        const error = Math.max(
            Math.abs(bar.top - lineTop),
            Math.abs(bar.bottom - (lineTop + lineHeight)),
            Math.abs(bar.top + bar.height / 2 - (lineTop + lineHeight / 2)),
            Math.abs(bar.left - (range?.left ?? textBox.left)),
        );
        return {
            range: range?.toJSON() ?? null,
            textBox: textBox.toJSON(),
            lineHeight,
            lineTop,
            row,
            overlay: overlay.getBoundingClientRect().toJSON(),
            caret: bar.toJSON(),
            caretHeight: getComputedStyle(caret).height,
            error,
        };
    }, { offset, caretSelector });
}

async function checkAlignment(page: Page, text: Locator, offset: number, step: string) {
    await expect(page.locator(caretSelector)).toHaveAttribute("data-offset", String(offset));
    let geometry = await measure(text, offset);
    try {
        await expect.poll(async () => {
            geometry = await measure(text, offset);
            return geometry.error;
        }).toBeLessThanOrEqual(2);
    } finally {
        const browser = page.context().browser();
        await test.info().attach(step, {
            contentType: "application/json",
            body: JSON.stringify({ browser: browser?.browserType().name(), version: browser?.version(), ...geometry }),
        });
    }
    expect(geometry.lineHeight).toBeGreaterThan(0);
    return geometry;
}

test("Text caret matches the single visual line at a keyboard-moved offset", async ({ page }) => {
    const { text, id } = await openText(page, 1, "abc");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await CursorValidator.assertCursorData(page, { activeItemId: id, cursorInstances: [{ itemId: id, offset: 1 }] });
    expect((await checkAlignment(page, text, 1, "single-line offset 1")).row).toBe(0);
    await expect(text).toHaveText("abc");
});

test("Empty Text caret matches the first editable line before and after typing", async ({ page }) => {
    const { text } = await openText(page, 2, "");
    const empty = await checkAlignment(page, text, 0, "empty first line");
    await page.keyboard.type("a");
    await expect(text).toHaveText("a");
    const typed = await checkAlignment(page, text, 1, "first line after typing");
    expect(Math.abs(empty.caret.top - typed.caret.top)).toBeLessThanOrEqual(2);
});

test("Wrapped Text caret follows keyboard movement and viewport reflow at the same logical offset", async ({ page }) => {
    const { text, id } = await openText(page, 3, wrapped);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    const first = await checkAlignment(page, text, 1, "wrapped first line");
    expect(first.row).toBe(0);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    const caret = page.locator(caretSelector);
    await expect(caret).not.toHaveAttribute("data-offset", /^[012]$/);
    const offset = Number(await caret.getAttribute("data-offset"));
    expect(offset).toBeGreaterThan(1);
    const later = await checkAlignment(page, text, offset, "wrapped later line");
    expect(later.row).toBeGreaterThan(first.row);

    await page.setViewportSize({ width: 520, height: 900 });
    await expect.poll(async () => (await measure(text, offset)).textBox.width).toBeLessThan(later.textBox.width);
    const resized = await checkAlignment(page, text, offset, "wrapped after viewport resize");
    expect(Math.abs(resized.range.left - later.range.left) + Math.abs(resized.lineTop - later.lineTop)).toBeGreaterThan(
        2,
    );
    await CursorValidator.assertCursorData(page, { activeItemId: id, cursorInstances: [{ itemId: id, offset }] });
    await expect(text).toHaveText(wrapped);
});
