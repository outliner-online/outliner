/** @feature SQL-6308ab1e */
import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { TestHelpers } from "../utils/testHelpers";
registerCoverageHooks();

test("a read-only demo board can refresh locally without changing the shared view", async ({ page }) => {
    await page.goto("/demo/-/kanbans/demo-tasks-kanban");
    const controls = page.getByTestId("select-refresh");
    await expect(controls.getByRole("spinbutton")).toHaveCount(0);
    const time = controls.locator("time");
    await expect(time).toBeVisible({ timeout: 30000 });
    const previous = await time.getAttribute("datetime");
    await page.evaluate(() => {
        const root = globalThis as any;
        const doc = root.__YJS_STORE__.yjsClient.getProject().ydoc;
        root.demoUpdates = 0;
        doc.on("update", () => root.demoUpdates++);
    });
    await controls.getByRole("button", { name: "Refresh now" }).click();
    await expect(time).not.toHaveAttribute("datetime", previous!);
    await expect(time).toBeVisible();
    await expect(controls.getByRole("spinbutton")).toHaveCount(0);
    expect(await page.evaluate(() => (globalThis as any).demoUpdates)).toBe(0);
});

for (const kind of ["grid", "calendar", "kanban"]) {
    test(`logging out invalidates a held ${kind} refresh and login restores progress`, async ({ page }, info) => {
        const { projectName } = await TestHelpers.seedProjectAndNavigate(page, info, ["Clock"]);
        await page.addScriptTag({ type: "module", url: "/src/tests/fixtures/select-refresh.mjs" });
        await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe));
        await page.evaluate(([name, kind]) => {
            const probe = (globalThis as any).refreshProbe;
            const id = probe.seed(kind, false);
            return probe.goto("/" + encodeURIComponent(name) + "/-/" + kind + "s/" + id);
        }, [projectName, kind]);
        const controls = page.getByTestId("select-refresh");
        await expect(controls.locator("time")).toBeVisible({ timeout: 30000 });
        if (kind === "grid") {
            await expect.poll(() => page.evaluate(() => (globalThis as any).refreshProbe.runs.length)).toBe(2);
        }
        await controls.getByRole("spinbutton").fill("10");
        await controls.getByText("Save interval").click();
        await page.evaluate(() => (globalThis as any).refreshProbe.hold = true);
        await controls.getByRole("button", { name: "Refresh now" }).click();
        await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe.release));
        await page.locator("button.logout-btn").click();
        await expect(controls).toHaveCount(0);
        const held = await page.evaluate(() => {
            const probe = (globalThis as any).refreshProbe;
            probe.release();
            return probe.runs.at(-1);
        });
        await expect(page.locator(".email-login-form")).toBeVisible();
        await expect(page.getByText(held, { exact: true })).toHaveCount(0);
        await page.locator("#email").fill("test@example.com");
        await page.locator("#password").fill("password");
        await page.locator("button.email-login-btn").click();
        await expect(controls.locator("time")).toBeVisible({ timeout: 30000 });
        await expect(controls.getByRole("spinbutton")).toHaveValue("10");
        await expect(page.getByText(/^refresh-initial-/).first()).toBeVisible();
        await expect(page.getByText(held, { exact: true })).toHaveCount(0);
    });
}

test("live Grid placements replace both deadlines but manual refresh stays local", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["Two clocks"]);
    await page.clock.install();
    await page.addScriptTag({ type: "module", url: "/src/tests/fixtures/select-refresh.mjs" });
    await page.waitForFunction(() => Boolean((globalThis as any).refreshProbe));
    await page.evaluate(() => {
        const probe = (globalThis as any).refreshProbe;
        probe.placeGrid(probe.seed("grid", true));
    });
    const controls = page.getByTestId("select-refresh");
    const first = controls.first();
    const second = controls.last();
    await expect(controls.locator("time")).toHaveCount(2, { timeout: 30000 });
    const count = () => page.evaluate(() => (globalThis as any).refreshProbe.runs.length);
    await expect.poll(count).toBe(4);
    async function save(seconds: string) {
        await first.getByRole("spinbutton").fill(seconds);
        await first.getByText("Save interval").click();
        await expect(second.getByRole("spinbutton")).toHaveValue(seconds);
    }
    await save("10");
    await page.clock.fastForward(5000);
    await save("86400");
    await page.clock.fastForward(11000);
    expect(await count()).toBe(4);
    const previous = await second.locator("time").getAttribute("datetime");
    await first.getByRole("button", { name: "Refresh now" }).click();
    await expect.poll(count).toBe(5);
    await expect(second.locator("time")).toHaveAttribute("datetime", previous!);
    await expect(second.getByRole("spinbutton")).toHaveValue("86400");
    await save("10");
    await page.clock.fastForward(10100);
    await expect.poll(count).toBe(7);
    await expect(second.locator("time")).not.toHaveAttribute("datetime", previous!);
    await second.getByRole("button", { name: "Off", exact: true }).click();
    await expect(first).toContainText("Auto refresh off");
    await page.clock.fastForward(21000);
    expect(await count()).toBe(7);
});
