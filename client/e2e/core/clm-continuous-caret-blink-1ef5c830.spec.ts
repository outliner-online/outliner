import "../utils/registerAfterEachSnapshot";
import { expect, type Page, test } from "@playwright/test";
import { CursorValidator } from "../utils/cursorValidation";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();
test.use({ reducedMotion: "no-preference" });

test.beforeEach(async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["Blink source", "Second line"]);
    await page.locator(".item-text").filter({ hasText: "Blink source" }).click();
    await expect(page.locator(".global-textarea")).toBeFocused();
});

async function observe(page: Page, mode: "blink" | "alias" | "reduce" = "blink", count = 1) {
    const carets = page.locator(".editor-overlay .cursor.active");
    await expect(carets).toHaveCount(count);
    const phases = await carets.evaluateAll(async (nodes, { mode, count }) => {
        const store = globalThis.editorOverlayStore;
        const proxy = store.getTextareaRef();
        const epoch = store.cursorBlinkEpoch;
        const motion = mode === "reduce" ? "reduce" : "no-preference";
        const preference = matchMedia(`(prefers-reduced-motion: ${motion})`);
        const phases: string[] = [];
        if (nodes.length !== count || !proxy) throw new Error("Missing carets or registered input proxy");

        // Keep the original DOM nodes for the entire observation, spanning over two 1.06s periods.
        const start = performance.now();
        for (;;) {
            if (store.getTextareaRef() !== proxy || document.activeElement !== proxy || !document.hasFocus()) {
                throw new Error("Outline lost proxy or document focus");
            }
            if (!preference.matches || !!document.querySelector(".alias-picker") !== (mode === "alias")) {
                throw new Error("Unexpected motion preference or alias picker visibility");
            }
            if (epoch !== store.cursorBlinkEpoch) throw new Error("Blink restarted while idle");

            const opacity = getComputedStyle(nodes[0]).opacity;
            if (opacity !== phases.at(-1)) phases.push(opacity);
            for (const node of nodes) {
                const css = getComputedStyle(node);
                const rect = node.getBoundingClientRect();
                if (
                    !node.isConnected || !node.matches(".editor-overlay .cursor.active")
                    || !rect.width || !rect.height || css.visibility !== "visible"
                ) {
                    throw new Error("Original active caret disappeared");
                }
                if (css.opacity !== opacity) throw new Error("Local carets are out of phase");
                if (
                    mode === "blink"
                        ? css.animationDuration !== "1.06s" || css.animationIterationCount !== "infinite"
                        : css.animationName !== "none"
                ) {
                    throw new Error(`Unexpected caret animation: ${css.animation}`);
                }
            }
            if (performance.now() - start >= 2400) return phases;
            await new Promise(requestAnimationFrame);
        }
    }, { mode, count });
    if (mode === "blink") {
        expect(phases.slice(0, 5)).toEqual(phases[0] === "1" ? ["1", "0", "1", "0", "1"] : ["0", "1", "0", "1", "0"]);
    } else expect(phases).toEqual(["1"]);
}

test("idle Text caret cycles continuously after click and search focus return", async ({ page }) => {
    await observe(page);
    const before = (await CursorValidator.getCursorData(page)).cursorInstances;
    expect(before).toHaveLength(1);
    const search = page.getByTestId("search-pages-input");
    await search.click();
    await expect(page.locator(".editor-overlay .cursor")).toHaveCount(0);
    await expect(search).toBeFocused();
    await page.locator(".global-textarea").focus();
    await observe(page);
    expect((await CursorValidator.getCursorData(page)).cursorInstances).toEqual(before);
});

test("alias picker holds a solid focused caret until Escape", async ({ page }) => {
    await observe(page);
    await page.keyboard.press("End");
    await page.keyboard.type("/alias");
    await page.keyboard.press("Enter");
    await expect(page.locator(".alias-picker")).toBeVisible();
    await page.locator(".global-textarea").focus();
    await observe(page, "alias");

    // A real caret movement must restart the blink epoch while the picker still owns suppression.
    const readEpoch = () => page.evaluate(() => globalThis.editorOverlayStore.cursorBlinkEpoch);
    const beforeMove = await readEpoch();
    await page.keyboard.press("ArrowLeft");
    await expect.poll(readEpoch).toBeGreaterThan(beforeMove);
    await observe(page, "alias");
    await page.keyboard.press("Escape");
    await expect(page.locator(".alias-picker")).toBeHidden();
    await observe(page);
});

test("reduced motion holds a solid caret and normal motion resumes blinking", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await observe(page, "reduce");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await observe(page);
});

test("multiple local Text carets cycle in phase", async ({ page }) => {
    await page.keyboard.press("Home");
    await page.keyboard.press("Control+Shift+Alt+ArrowDown");
    await observe(page, "blink", 2);
});

test("moving and typing each restart visible blinking from the invisible phase", async ({ page }) => {
    const caret = page.locator(".editor-overlay .cursor.active");
    await page.keyboard.press("Home");
    await expect(caret).toHaveCSS("opacity", "0");
    await page.keyboard.press("ArrowRight");
    await CursorValidator.assertCursorBlinkPhaseOn(page);
    await expect(caret).toHaveAttribute("data-offset", "1");
    await observe(page);
    await expect(caret).toHaveCSS("opacity", "0");
    await page.keyboard.type("X");
    await CursorValidator.assertCursorBlinkPhaseOn(page);
    await expect(page.locator(".item-text").filter({ hasText: "BXlink source" })).toBeVisible();
    // Allow the input and native selection updates to finish before tracking one idle node.
    await expect(caret).toHaveCSS("opacity", "0");
    await observe(page);
});
