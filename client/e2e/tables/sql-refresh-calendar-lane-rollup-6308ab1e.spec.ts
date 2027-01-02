/** @feature SQL-6308ab1e */
import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { enableRefresh, mountRefreshProbe, readRefreshSources } from "../utils/selectRefreshAuthority";

registerCoverageHooks();

test("a Calendar lane drag from previous SQL cannot resume against the same row", async ({ page }, info) => {
    await mountRefreshProbe(page, info);
    const { old, current } = await page.evaluate(() => (globalThis as any).refreshProbe.seedCalendarLaneDrag());
    const handle = (key: string) => page.getByTestId(`calendar-entry-lane-handle-outline_items:${key}`);
    const refresh = page.getByRole("button", { name: "Refresh now" });
    const done = page.getByTestId("calendar-lane-header-done");
    const open = page.getByTestId("calendar-lane-header-open");
    await expect(handle(old)).toBeVisible({ timeout: 30000 });
    const mounted = (await page.getByTestId("calendar-view").elementHandle())!;
    const transfer = await page.evaluateHandle(() => new DataTransfer());
    await handle(old).dispatchEvent("dragstart", { dataTransfer: transfer });
    await done.dispatchEvent("dragover", { dataTransfer: transfer });
    await expect(done.getByText("move here")).toBeVisible();

    const baseline = await page.evaluate(() => {
        const probe = (globalThis as any).refreshProbe;
        probe.switchLaneQuery();
        return probe.sourceState() as Awaited<ReturnType<typeof readRefreshSources>>;
    });
    await expect(page.getByText("refresh-current-Source A", { exact: true })).toBeVisible();
    await expect(refresh).toBeEnabled();
    expect(await mounted.evaluate(node => node.isConnected)).toBe(true);
    await expect(done.getByText("move here")).toHaveCount(0);
    await done.dispatchEvent("dragover", { dataTransfer: transfer });
    await expect(done.getByText("move here")).toHaveCount(0);
    await done.dispatchEvent("drop", { dataTransfer: transfer });
    await transfer.dispose();
    expect(await readRefreshSources(page)).toEqual(baseline);

    const fresh = await page.evaluateHandle(() => new DataTransfer());
    await handle(current).dispatchEvent("dragstart", { dataTransfer: fresh });
    await open.dispatchEvent("dragover", { dataTransfer: fresh });
    await expect(open.getByText("move here")).toBeVisible();
    await open.dispatchEvent("drop", { dataTransfer: fresh });
    await fresh.dispose();
    await expect.poll(async () => (await readRefreshSources(page)).sources)
        .toEqual([baseline.sources[0], { ...baseline.sources[1], tags: ["open"] }]);
});

test("a Gantt roll-up cannot shift its expired subtree across a refresh", async ({ page }, info) => {
    await mountRefreshProbe(page, info);
    const { old, current, expiring } = await page.evaluate(() => (globalThis as any).refreshProbe.seedCalendarRollup());
    const bar = (key: string) => page.getByTestId(`calendar-gantt-bar-outline_items:${key}`);
    const tooltip = page.getByTestId("calendar-drag-tooltip");
    await expect(bar(old)).toHaveClass(/\brollup\b/, { timeout: 30000 });
    await expect(bar(current)).toHaveClass(/\brollup\b/);
    const mounted = (await page.getByTestId("calendar-gantt-chart").elementHandle())!;
    await enableRefresh(page);
    const baseline = await readRefreshSources(page);

    await bar(old).scrollIntoViewIfNeeded();
    const box = (await bar(old).boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
        await page.mouse.move(x + 45, y);
        await expect(tooltip).toBeVisible();
        await page.clock.fastForward(60100);
        await expect(page.getByTestId(`calendar-gantt-row-outline_items:${expiring}`)).toHaveCount(0);
        await expect(bar(old)).not.toHaveClass(/\brollup\b/);
        expect(await mounted.evaluate(node => node.isConnected)).toBe(true);
        await expect(tooltip).toHaveCount(0);
        await page.mouse.move(x + 70, y);
        await expect(tooltip).toHaveCount(0);
    } finally {
        await page.mouse.up();
    }
    expect(await readRefreshSources(page)).toEqual(baseline);

    const refresh = page.getByRole("button", { name: "Refresh now" });
    await expect(refresh).toBeEnabled();
    await bar(current).hover();
    // Keep another interval from invalidating the fresh gesture while it is held.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await expect.poll(() => refresh.isEnabled()).toBe(true);
    const freshBar = (await bar(current).boundingBox())!;
    // The day scale covers 30 days. Move by one day's width to exercise a fresh pointer commit.
    const dayWidth = await bar(current).evaluate(node => node.parentElement!.getBoundingClientRect().width / 30);
    const freshX = freshBar.x + freshBar.width / 2;
    const freshY = freshBar.y + freshBar.height / 2;
    await page.mouse.move(freshX, freshY);
    await page.mouse.down();
    try {
        await page.mouse.move(freshX + dayWidth, freshY);
        await expect(tooltip).toHaveText(/^\+1 day → /);
    } finally {
        await page.mouse.up();
    }
    const shifted = baseline.sources.map((item, index) =>
        index % 2 === 0
            ? item
            : { ...item, start: new Date(Date.parse(item.start) + 86400000).toISOString() }
    );
    await expect.poll(async () => (await readRefreshSources(page)).sources).toEqual(shifted);
});
