import { expect, type Page, type TestInfo } from "@playwright/test";
import { writeFileSync } from "node:fs";

export function observeTouchesAndInput(page: Page) {
    return page.evaluateHandle(() => {
        const taps: { control: string; height: number; }[] = [];
        document.addEventListener("pointerdown", event => {
            if (!event.isTrusted || event.pointerType !== "touch") return;
            const button = (event.target as Element).closest(".search-navigation button, .close-btn");
            if (button) {
                taps.push({
                    control: button.textContent!.trim(),
                    height: window.visualViewport!.height,
                });
            }
        }, { capture: true, passive: true });
        const inputs: string[] = [];
        document.addEventListener("input", event => {
            if (
                event.isTrusted && event.target instanceof HTMLInputElement
                && event.target.id === "search-input"
            ) {
                inputs.push(event.target.value);
            }
        }, { capture: true, passive: true });
        return { taps, inputs };
    });
}

export function observeScreen(
    page: Page,
    url: string,
    info: TestInfo,
    adb: (...args: string[]) => Buffer,
    record: (data: object) => void,
) {
    const query = page.getByTestId("search-input");
    const shell = (...args: string[]) => adb("shell", ...args).toString().trim();
    const active = page.locator(".active-search-item .item-text").filter({
        has: page.locator('.search-highlight[aria-current="true"]'),
    });
    const imeState = () => shell("dumpsys", "input_method").match(/\bmInputShown=(true|false)\b/)?.[1];
    const capture = async (step: string, shown: boolean) => {
        await expect.poll(imeState, { timeout: 10000 }).toBe(String(shown));
        const state = await page.evaluate(() => {
            const v = window.visualViewport!;
            const toolbar = document.querySelector("header.main-toolbar")!;
            const controls = Array.from(
                document.querySelectorAll(".search-panel #search-input, .search-panel .close-btn"),
            );
            return {
                width: v.width,
                height: v.height,
                top: v.offsetTop,
                reachable: controls.map(el => {
                    const r = el.getBoundingClientRect();
                    return r.top >= Math.max(v.offsetTop, toolbar.getBoundingClientRect().bottom)
                        && r.bottom <= v.offsetTop + v.height && r.left >= v.offsetLeft
                        && r.right <= v.offsetLeft + v.width
                        && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
                }),
            };
        });
        writeFileSync(info.outputPath(step + ".png"), adb("exec-out", "screencap", "-p"));
        record({
            step,
            shown,
            state,
            target: await active.allTextContents(),
            query: await query.count() ? await query.inputValue() : undefined,
        });
        expect(state.reachable).toEqual(step.endsWith("closed") ? [] : [true, true]);
        await expect(page).toHaveURL(url);
        return state.height;
    };
    return { active, imeState, capture };
}
