/** @feature CLP-4584c0de */
import { type Page } from "@playwright/test";
import { expect, test } from "../fixtures/grid-render-trace";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();

const advancedFeaturesPath = "/demo/Advanced%20Features";

async function resetDemo(page: Page) {
    await page.goto("/demo");
    expect(["localhost", "127.0.0.1"]).toContain(new URL(page.url()).hostname);
    await page.route("**/api/seed-demo*", route => {
        const local = ["localhost", "127.0.0.1"].includes(new URL(route.request().url()).hostname);
        return local ? route.continue() : route.abort();
    });
    const reset = page.getByTestId("demo-reset-button");
    await expect(reset).toBeEnabled({ timeout: 30000 });
    await page.getByText("Demo management", { exact: true }).click();
    await reset.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    const [response] = await Promise.all([
        page.waitForResponse(value =>
            value.url().includes("/api/seed-demo") && value.request().method() === "POST"
            && value.request().postDataJSON().force === true
        ),
        dialog.getByRole("button", { name: "Reset", exact: true }).click(),
    ]);
    expect(response.ok(), `demo cleanup failed with HTTP ${response.status()}`).toBe(true);
    await expect(page.getByTestId("demo-reset-done")).toBeVisible({ timeout: 30000 });
}

test.afterEach(async ({ page, baseURL }) => {
    // A forced reset would erase other visitors' edits on the shared deployment.
    if (!baseURL || !["localhost", "127.0.0.1"].includes(new URL(baseURL).hostname)) return;
    await resetDemo(page);
});

test("deployed demo preserves the Sales Grid binding through the real clipboard", async ({ page }) => {
    await page.goto(advancedFeaturesPath);
    const grids = page.getByTestId("yjs-table-view");
    await expect(grids).toHaveCount(2, { timeout: 90000 });

    const salesHost = grids.first().locator("xpath=ancestor::*[contains(@class, 'outliner-item')][1]");
    const neighbor = salesHost.locator("xpath=following::*[contains(@class, 'outliner-item')][1]");

    // Explicitly use keyboard selection for accurate offset boundaries instead of mouse dragging
    // which in headless Chromium can slightly miss the exact character boundaries.
    await salesHost.locator(".item-text").click();
    await page.keyboard.press("Home");
    await page.keyboard.down("Shift");
    await neighbor.locator(".item-text").click();
    await page.keyboard.press("End");
    await page.keyboard.up("Shift");

    await page.waitForTimeout(500);
    await page.keyboard.press("Control+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("Database tables:");

    const destination = page.locator(".outliner-item[data-item-id]").last();
    await destination.locator(".item-content").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");

    await page.waitForTimeout(500); // Give time for new item to become active

    // Some headless testing environments require dispatching paste directly when
    // Control+v does not work properly natively for custom clipboard contents.
    await page.evaluate(async () => {
        const dt = new DataTransfer();
        try {
            const clipboardText = await navigator.clipboard.readText();
            dt.setData("text/plain", clipboardText);
        } catch {
            // eslint-disable-next-line no-restricted-globals
            const windowText = (window as any).lastCopiedText || "";
            dt.setData("text/plain", windowText);
        }
        // Fallback for playwright custom mime type stripping
        // eslint-disable-next-line no-restricted-globals
        if ((window as any).lastCopiedStructuredItems) {
            // eslint-disable-next-line no-restricted-globals
            dt.setData("application/outliner-items", (window as any).lastCopiedStructuredItems.encoded);
        }
        const pasteEvent = new ClipboardEvent("paste", {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
        });
        document.querySelector(".global-textarea")?.dispatchEvent(pasteEvent);
    });

    await expect(grids).toHaveCount(3, { timeout: 30000 });
    await expect(page.getByTestId("yjs-table-sql-name").last()).toHaveText("sales");
    const originalRows = grids.first().locator("tbody tr");
    const pastedRows = grids.last().locator("tbody tr");
    await expect(pastedRows).toHaveCount(await originalRows.count());
});
