/** @feature SQL-6308ab1e */
import { expect as playwrightExpect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import {
    enableRefresh,
    mountRefreshProbe,
    readRefreshSources,
    startCalendarGesture,
} from "../utils/selectRefreshAuthority";

registerCoverageHooks();
const expect = playwrightExpect.configure({ timeout: 15000 });

for (const kind of ["move", "resize"] as const) {
    test(`Calendar cancels an expired row's held ${kind} and allows a fresh gesture`, async ({ page }, info) => {
        await mountRefreshProbe(page, info);
        const { old, current } = await page.evaluate(() => (globalThis as any).refreshProbe.seedExpiringCalendar());
        const view = page.getByTestId("calendar-view");
        const entry = (key: string) => view.getByTestId(`calendar-entry-outline_items:${key}`);
        const target = (key: string) =>
            kind === "move"
                ? entry(key).getByTestId("calendar-entry-title")
                : entry(key).getByTestId(`calendar-entry-resize-outline_items:${key}`);
        const tooltip = view.getByTestId("calendar-drag-tooltip");
        await expect(entry(old)).toBeVisible({ timeout: 30000 });
        await expect(entry(current)).toBeVisible();
        await enableRefresh(page);
        const baseline = await readRefreshSources(page);
        const originalPlacement = (await entry(old).getAttribute("style"))!;

        const point = await startCalendarGesture(page, target(old));
        try {
            await expect(tooltip).toBeVisible();
            await expect(entry(old)).not.toHaveAttribute("style", originalPlacement);
            await page.evaluate(() => (globalThis as any).refreshProbe.hold = true);
            await page.clock.fastForward(60100);
            await expect.poll(() => page.evaluate(() => Boolean((globalThis as any).refreshProbe.release)))
                .toBe(true);
            expect(await page.evaluate(() => (globalThis as any).refreshProbe.runs.at(-1))).toBe("refresh-current");
            await expect(tooltip).toHaveCount(0);
            await expect(entry(old)).toHaveAttribute("style", originalPlacement);
            await page.evaluate(() => (globalThis as any).refreshProbe.release());
            await expect(entry(old)).toHaveCount(0);
            await expect(entry(current)).toBeVisible();
            await expect(tooltip).toHaveCount(0);
            await page.mouse.move(point.x, point.y + 24);
            await expect(tooltip).toHaveCount(0);
        } finally {
            await page.mouse.up();
        }
        expect(await readRefreshSources(page)).toEqual(baseline);

        const fresh = await startCalendarGesture(page, target(current));
        try {
            await expect(tooltip).toBeVisible();
            await page.mouse.move(fresh.x, fresh.y + 24);
        } finally {
            await page.mouse.up();
        }
        const expectedCurrent = { ...baseline.sources[1] };
        if (kind === "move") {
            expectedCurrent.start = new Date(Date.parse(expectedCurrent.start) + 30 * 60000).toISOString();
        } else {
            expectedCurrent.duration = "PT1H10M";
        }
        await expect.poll(async () => (await readRefreshSources(page)).sources)
            .toEqual([baseline.sources[0], expectedCurrent]);
    });
}
