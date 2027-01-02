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
const viewIds = { grid: "yjs-table-view", kanban: "kanban-board", calendar: "calendar-view" };

for (const kind of ["grid", "kanban", "calendar"] as const) {
    for (const embedded of [true, false]) {
        test(`${embedded ? "embedded" : "standalone"} ${kind} refuses a stale edit after switching held SQL`,
            async ({ page }, info) => {
                const { projectName } = await mountRefreshProbe(page, info);
                const { id, old, current } = await page.evaluate(
                    ([kind, embedded]) => (globalThis as any).refreshProbe.seedWritableSwitch(kind, embedded),
                    [kind, embedded] as const,
                );
                if (!embedded) {
                    const route = `/${encodeURIComponent(projectName)}/-/${kind}s/${id}`;
                    await page.evaluate(path => (globalThis as any).refreshProbe.goto(path), route);
                }
                const view = page.getByTestId(viewIds[kind]);
                const controls = view.getByTestId("select-refresh");
                const oldMarker = kind === "kanban" ? "Source A" : "refresh-original";
                const newMarker = kind === "kanban" ? "Source B" : "refresh-current";
                const title = (key: string) =>
                    view.getByTestId(`calendar-entry-outline_items:${key}`).getByTestId("calendar-entry-title");
                const textEditor = kind === "grid"
                    ? view.locator('td[data-col="text"] textarea.cell-input')
                    : view.getByRole("textbox", { name: "Edit text", exact: true });
                const textCell = (value: string) =>
                    kind === "grid"
                        ? view.locator('td[data-col="text"]').getByText(value, { exact: true })
                        : view.getByText(value, { exact: true });
                const tooltip = view.getByTestId("calendar-drag-tooltip");

                await expect(view.getByText(oldMarker, { exact: true })).toBeVisible({ timeout: 30000 });
                const mounted = (await view.elementHandle())!;
                if (kind === "grid") {
                    await expect.poll(() => page.evaluate(() => (globalThis as any).refreshProbe.runs.length)).toBe(2);
                    await expect(textCell("Source A")).toHaveAttribute("aria-disabled", "false");
                }
                await enableRefresh(page);
                const beforeHold = await readRefreshSources(page);
                if (kind === "kanban") expect(beforeHold.tableDoc?.length).toBeGreaterThan(0);
                let gesture = kind === "calendar" ? await startCalendarGesture(page, title(old)) : undefined;
                try {
                    const staleEditor = await (async () => {
                        if (gesture) {
                            await expect(tooltip).toBeVisible();
                            return undefined;
                        }
                        await textCell("Source A").click();
                        await textEditor.fill("Stale edit");
                        await expect(textEditor).toBeFocused();
                        return (await textEditor.elementHandle())!;
                    })();
                    await page.evaluate(() => (globalThis as any).refreshProbe.hold = true);
                    await page.clock.fastForward(10100);
                    await expect.poll(() => page.evaluate(() => Boolean((globalThis as any).refreshProbe.release)))
                        .toBe(true);
                    expect(await page.evaluate(() => (globalThis as any).refreshProbe.runs.at(-1)))
                        .toBe("refresh-original");
                    await expect(controls).toContainText("Loading");
                    if (gesture) await expect(tooltip).toHaveCount(0);
                    else await expect(textEditor).toHaveCount(0);
                    expect(await readRefreshSources(page)).toEqual(beforeHold);

                    const baseline = await view.evaluate((root, kind) => {
                        const probe = (globalThis as any).refreshProbe;
                        probe.staleAuthority = false;
                        new MutationObserver(() => {
                            const oldAction = kind === "calendar"
                                ? root.querySelector('.timed-entry:not(.not-writable)[aria-label="refresh-original"]')
                                : [...root.querySelectorAll(kind === "grid"
                                    ? 'td[data-col="text"] button[aria-disabled="false"], td[data-col="text"] textarea'
                                    : ".card .title-field button:not(:disabled), .card .title-field input")]
                                    .some(control =>
                                        control.textContent?.trim() === "Source A"
                                        || (control as HTMLInputElement).value === "Stale edit"
                                    );
                            if (oldAction) probe.staleAuthority = true;
                        }).observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
                        probe.switchWritable();
                        return probe.sourceState() as Awaited<ReturnType<typeof readRefreshSources>>;
                    }, kind);
                    expect(baseline.writes).toBe(beforeHold.writes + 1);
                    expect(baseline.tableDoc).toEqual(beforeHold.tableDoc);
                    expect(baseline.sources).toEqual(beforeHold.sources);
                    await page.evaluate(() => (globalThis as any).refreshProbe.release());
                    await expect(view.getByText(newMarker, { exact: true })).toBeVisible();
                    await expect.poll(() => page.evaluate(() => Boolean((globalThis as any).refreshProbe.release)))
                        .toBe(false);

                    if (gesture) {
                        await page.mouse.move(gesture.x, gesture.y + 24);
                        await expect(tooltip).toHaveCount(0);
                    } else {
                        // Deliver the pending Enter to its original editor, even if the view has detached it.
                        await staleEditor!.dispatchEvent("keydown", { key: "Enter", code: "Enter", bubbles: true });
                    }
                    await expect(view.getByText(oldMarker, { exact: true })).toHaveCount(0);
                    expect(await mounted.evaluate(node => node.isConnected)).toBe(true);
                    if (gesture) {
                        await page.mouse.up();
                        gesture = undefined;
                    }
                    expect(await readRefreshSources(page)).toEqual(baseline);
                    expect(await page.evaluate(() => (globalThis as any).refreshProbe.staleAuthority)).toBe(false);

                    const updated = { ...baseline.sources[1] };
                    if (kind === "calendar") {
                        await title(current).press("ArrowDown");
                        updated.start = new Date(Date.parse(updated.start) + 15 * 60000).toISOString();
                    } else {
                        await textCell("Source B").click();
                        await textEditor.fill("Fresh edit");
                        await textEditor.press("Enter");
                        updated.text = "Fresh edit";
                    }
                    await expect.poll(async () => (await readRefreshSources(page)).sources)
                        .toEqual([baseline.sources[0], updated]);
                    if (kind === "kanban") {
                        await expect(view.getByText("Fresh edit", { exact: true })).toBeVisible();
                        await expect(textEditor).toHaveCount(0);
                        await expect(view.getByTestId("kanban-operation-message")).toHaveCount(0);
                        expect((await readRefreshSources(page)).tableDoc).not.toEqual(baseline.tableDoc);
                    }
                    expect(await page.evaluate(() => (globalThis as any).refreshProbe.staleAuthority)).toBe(false);
                } finally {
                    if (gesture) await page.mouse.up();
                }
            });
    }
}
