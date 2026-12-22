import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature SRE-002
 *  Title   : Demo Reset Read-Only Feedback
 */
import { expect } from "@playwright/test";
import { openReset, regularProject, test } from "../utils/projectListFixture";

test("demo reset read-only feedback", async ({ page, isolated }) => {
    await regularProject(page, isolated);

    // Set metadata.isResetting via Y.Doc directly to trigger read-only state
    await page.evaluate(() => {
        const store = (globalThis as any).generalStore;
        const project = store?.project;
        if (project && project.ydoc) {
            project.ydoc.getMap("metadata").set("isResetting", true);
            project.ydoc.getMap("metadata").set("resetStartedAt", Date.now());
        }
    });

    // Verify the banner is visible
    const banner = page.locator(".reset-banner");
    await expect(banner).toBeVisible({ timeout: 5000 });
    await expect(banner).toHaveText("Demo content is being reset — editing is paused.");
    await expect(banner).toHaveAttribute("role", "status");
    await expect(banner).toHaveAttribute("aria-live", "polite");

    // Clear isResetting flag
    await page.evaluate(() => {
        const store = (globalThis as any).generalStore;
        const project = store?.project;
        if (project && project.ydoc) {
            project.ydoc.getMap("metadata").set("isResetting", false);
        }
    });

    // Verify banner is hidden
    await expect(banner).toBeHidden({ timeout: 5000 });
});

test("Japanese demo cancellation, pending lock, success and rate limit use only the selected room", async ({ page, isolated }) => {
    expect(isolated.port).toBeGreaterThan(0);
    await regularProject(page, isolated);
    const manual: unknown[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => release = resolve);
    await page.route("**/api/seed-demo*", async route => {
        const body = route.request().postDataJSON();
        if (body.force) {
            manual.push(body);
            await held;
        }
        await route.fallback();
    });
    await page.goto("/demo-ja");
    const links = page.getByTestId("demo-page-list").getByRole("link");
    await expect(links.first()).toBeVisible();
    const before = await links.allTextContents();
    await page.waitForFunction(() => !!(globalThis as any).__USER_MANAGER__?.auth?.currentUser?.uid);
    const start = page.getByRole("button", { name: "+ New page", exact: true });
    await start.click();
    const input = page.getByLabel("New page name");
    await input.fill("Blocked during reset");
    await expect(page.getByText(/resets every 24 hours/)).toBeVisible();
    await expect(page.getByTestId("demo-reset-button")).toBeHidden();
    const dialog = await openReset(page);
    await expect(dialog).toContainText("“demo-ja”");
    await expect(dialog).toContainText("erase all current edits for everyone sharing this demo");
    expect(manual).toEqual([]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(links).toHaveText(before);
    await openReset(page);
    expect(manual).toEqual([]);
    const confirm = dialog.getByRole("button", { name: "Reset", exact: true });
    await confirm.click();
    const request = { project: "demo-ja", force: true };
    try {
        await expect.poll(() => manual).toEqual([request]);
        await expect(page.getByText("Resetting...", { exact: true })).toBeVisible();
        await expect(start).toHaveCount(0);
        await expect(input).toHaveCount(0);
        await expect(page.getByLabel("Create new page")).toHaveCount(0);
        await expect(links).toHaveText(before);
        await page.getByText("Demo management", { exact: true }).click();
        await expect(page.getByTestId("demo-reset-button")).toBeDisabled();
        await page.getByText("Demo management", { exact: true }).click();
    } finally {
        release();
    }
    await expect(page.getByTestId("demo-reset-done")).toBeVisible();
    await expect(links.first()).toBeVisible();
    await expect(start).toBeVisible();
    await expect(links.filter({ hasText: "Blocked during reset" })).toHaveCount(0);
    expect(manual).toEqual([request]);
    await openReset(page);
    await confirm.click();
    await expect(page.getByTestId("demo-reset-error")).toContainText("once every 5 minutes");
    expect(manual).toEqual([request, request]);
});

test("failed manual reset leaves visible feedback and allows another attempt", async ({ page, isolated }) => {
    expect(isolated.port).toBeGreaterThan(0);
    await page.goto("/demo");
    await expect(page.getByTestId("demo-page-list")).toBeVisible();
    await page.route("**/api/seed-demo*",
        route => route.request().postDataJSON().force ? route.abort("failed") : route.fallback());
    const dialog = await openReset(page);
    await dialog.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(page.getByTestId("demo-reset-error")).toContainText("Failed to connect");
    await openReset(page);
});

test("a confirmed server reset pauses a second visitor's editor and restores the template", async ({ page, isolated }) => {
    expect(isolated.port).toBeGreaterThan(0);
    await page.goto("/demo");
    await expect(page.getByTestId("demo-page-list")).toBeVisible();
    const editor = await page.context().newPage();
    await editor.goto("/demo/Welcome");
    await expect(editor.getByTestId("outliner-base")).toBeVisible();
    await isolated.request("holdDemoTables", {});
    try {
        const dialog = await openReset(page);
        await dialog.getByRole("button", { name: "Reset", exact: true }).click();
        const alert = editor.getByRole("alert").filter({ hasText: "Editing is temporarily paused." });
        await expect(alert).toBeVisible({ timeout: 15000 });
        await expect(editor.getByTestId("outliner-base")).toBeHidden();
    } finally {
        await isolated.request("releaseDemoTables", {});
    }
    await expect(page.getByTestId("demo-reset-done")).toBeVisible();
    await expect(editor.getByTestId("outliner-base")).toBeVisible();
    await expect(editor.getByText("Demo content is being reset", { exact: true })).toBeHidden();
    await editor.close();
});
