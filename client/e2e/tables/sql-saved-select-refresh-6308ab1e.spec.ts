/** @feature SQL-6308ab1e */
import { expect as playwrightExpect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";
registerCoverageHooks();
const expect = playwrightExpect.configure({ timeout: 10000 });

for (const kind of ["grid", "kanban", "calendar"]) {
    for (const embedded of [true, false]) {
        test(`${embedded ? "embedded" : "standalone"} ${kind} refreshes clock SQL and fences held results`,
            async ({ page }, info) => {
                const scheduled: string[] = [];
                page.on("request", request => {
                    if (request.url().includes("/api/schedules/run-now")) scheduled.push(request.url());
                });
                const { projectName } = await TestHelpers.seedProjectAndNavigate(page, info, ["Clock"]);
                await page.clock.install();
                await page.addScriptTag({ type: "module", url: "/src/tests/fixtures/select-refresh.mjs" });
                await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe));
                const id = await page.evaluate(
                    ([kind, embedded]) => (globalThis as any).refreshProbe.seed(kind, embedded),
                    [kind, embedded],
                );
                const base = "/" + encodeURIComponent(projectName);
                const route = base + "/-/" + kind + "s/" + id;
                const go = (url: string) => page.evaluate(url => (globalThis as any).refreshProbe.goto(url), url);
                if (!embedded) await go(route);
                const controls = page.getByTestId("select-refresh");
                const button = controls.getByRole("button", { name: "Refresh now" });
                const interval = controls.getByRole("spinbutton");
                const count = () => page.evaluate(() => (globalThis as any).refreshProbe.runs.length);
                const hasHeldRun = () => page.evaluate(() => Boolean((globalThis as any).refreshProbe.release));
                const visible = async (label: string) => {
                    await expect(button).toBeEnabled({ timeout: 30000 });
                    const title = page.getByText(new RegExp("^refresh-" + label + "-[0-9.]+$")).first();
                    await expect(title).toBeVisible();
                    const value = await title.innerText();
                    // Grid's independent INSERT resolver also executes the saved SQL.
                    expect(await page.evaluate(() => (globalThis as any).refreshProbe.runs)).toContain(value);
                    return value;
                };
                await visible("initial");
                await expect(controls).toContainText("Auto refresh off");
                // Wait for both independent initial Grid consumers before checking Off.
                if (kind === "grid") await expect.poll(count).toBe(2);
                const initial = await count();
                await page.clock.fastForward(21000);
                expect(await count()).toBe(initial);
                await page.evaluate(() => (globalThis as any).refreshProbe.switch("old"));
                await expect(page.getByText(/^refresh-old-/).first()).toBeVisible();
                await visible("old");
                if (kind === "grid") await expect.poll(count).toBe(initial + 2);
                for (const invalid of ["9", "10.5", "86401"]) {
                    await interval.fill(invalid);
                    await controls.getByText("Save interval").click();
                    await expect(controls.getByRole("alert")).toBeVisible();
                    await expect(controls).toContainText("Auto refresh off");
                }
                await interval.fill("10");
                await controls.getByText("Save interval").click();
                await expect(controls).toContainText("Auto refresh 10s");
                expect(await page.evaluate(() => (globalThis as any).refreshProbe.entry.get("refreshIntervalSeconds")))
                    .toBe(10);
                const before = await visible("old");
                const writes = () => page.evaluate(() => (globalThis as any).refreshProbe.writes);
                const baseline = await writes();
                const tick = () => page.clock.fastForward(10100);
                await tick();
                await expect(page.getByText(before, { exact: true })).toHaveCount(0);
                await visible("old");
                const success = await controls.locator("time").getAttribute("datetime");
                await page.evaluate(() => (globalThis as any).refreshProbe.fail = true);
                await button.click();
                await expect(controls).toContainText("Refresh failed");
                await expect(controls.locator("time")).toHaveAttribute("datetime", success!);
                await tick();
                await expect(controls).not.toContainText("Refresh failed");
                await visible("old");
                const slow = await count();
                await page.evaluate(() => (globalThis as any).refreshProbe.hold = true);
                await tick();
                await expect.poll(hasHeldRun).toBe(true);
                await page.clock.fastForward(31000);
                await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
                const accepted = await page.evaluate(() => {
                    const p = (globalThis as any).refreshProbe;
                    p.release();
                    return p.runs.at(-1);
                });
                await expect.poll(() => page.getByText(accepted, { exact: true }).first().isVisible()).toBe(true);
                await expect.poll(() => button.isEnabled()).toBe(true);
                await page.clock.fastForward(9999);
                expect(await count()).toBe(slow + 1);
                await page.clock.fastForward(1);
                const runs = slow + 2;
                await expect.poll(count).toBe(runs);
                await expect.poll(() => button.isEnabled()).toBe(true);
                await page.evaluate(() => (globalThis as any).refreshProbe.hidden(true));
                await page.clock.fastForward(31000);
                expect(await count()).toBe(runs);
                await page.evaluate(() => {
                    const p = (globalThis as any).refreshProbe;
                    p.hold = true;
                    p.hidden(false);
                });
                // Poll from Node while the browser deadline clock is stopped.
                await expect.poll(hasHeldRun).toBe(true);
                await expect.poll(() => controls.textContent()).toContain("Loading");
                expect(await count()).toBe(runs + 1);
                await page.clock.fastForward(31000);
                await page.evaluate(() => (globalThis as any).refreshProbe.hidden(true));
                await tick();
                await page.evaluate(() => (globalThis as any).refreshProbe.hidden(false));
                expect(await count()).toBe(runs + 1);
                expect(await writes()).toBe(baseline);
                await page.clock.resume();
                const held = await page.evaluate(() => {
                    const p = (globalThis as any).refreshProbe;
                    const held = p.runs.at(-1);
                    p.stale = false;
                    new MutationObserver(() => {
                        if (document.body.innerText.includes(held)) p.stale = true;
                    }).observe(document.body, { subtree: true, childList: true, characterData: true });
                    p.switch("current");
                    return held;
                });
                await page.evaluate(() => (globalThis as any).refreshProbe.release());
                await expect(page.getByText(/^refresh-current-/).first()).toBeVisible();
                expect(await page.evaluate(() =>
                    (globalThis as any).refreshProbe.runs.filter(
                        (title: string) => !title.startsWith("refresh-current-"),
                    ).length
                )).toBe(runs + 1);
                const current = await visible("current");
                await tick();
                await expect(page.getByText(current, { exact: true })).toHaveCount(0);
                await visible("current");
                await expect(page.getByText(held, { exact: true })).toHaveCount(0);
                expect(await page.evaluate(() => (globalThis as any).refreshProbe.stale)).toBe(false);
                if (embedded) {
                    await go(route);
                    await expect(interval).toHaveValue("10");
                    await visible("current");
                }
                await controls.getByRole("button", { name: "Off", exact: true }).click();
                const stopped = await count();
                await tick();
                expect(await count()).toBe(stopped);
                await interval.fill("10");
                await controls.getByText("Save interval").click();
                await go(base + "/-/" + kind + "s");
                await expect(controls).toHaveCount(0);
                const disposed = await count();
                await tick();
                expect(await count()).toBe(disposed);
                expect(scheduled).toEqual([]);
            });
    }
}
