import type { Locator, Page } from "@playwright/test";
import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
import { expect, test } from "../fixtures/console-forward";
import { TestHelpers } from "../utils/testHelpers";

test("Search panel input focuses automatically when opened", async ({ page }, testInfo) => {
    await TestHelpers.seedProjectAndNavigate(page, testInfo);

    // Open Search Panel
    await page.getByTestId("search-toggle-button").click();
    await expect(page.getByTestId("search-panel")).toBeVisible();

    // Assert input is focused
    const searchInput = page.getByTestId("search-input");
    await expect(searchInput).toBeFocused();

    // Try typing
    await page.keyboard.type("grandchild");
    await expect(searchInput).toHaveValue("grandchild");
});

async function expectPointerTarget(control: Locator) {
    await expect(control).toBeInViewport({ ratio: 1 });
    expect(await control.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
}

async function checkPanel(page: Page, width: number, height: number) {
    const panel = page.getByTestId("search-panel");
    const input = panel.getByTestId("search-input");
    const close = panel.getByLabel("Close Search Panel");
    if (width <= 768) await page.getByRole("button", { name: "Page actions", exact: true }).click();
    await page.getByTestId("search-toggle-button").click();
    await expect(input).toBeFocused();
    const header = (await page.locator('header[data-testid="main-toolbar"]').boundingBox())!;
    const box = (await panel.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    await expectPointerTarget(input);
    await expectPointerTarget(close);
    await input.click();
    for (const el of [panel.getByTestId("search-results-hits"), panel.getByText("Previous"), panel.getByText("Next")]) {
        await expect(el).toBeInViewport({ ratio: 1 });
    }
    await expect(panel.getByTestId("replace-input")).toBeVisible();
    await expect(panel.getByLabel("Include page titles")).toBeVisible();
    for (const el of await panel.locator("input, button, select, label").all()) {
        await el.scrollIntoViewIfNeeded();
        await expectPointerTarget(el);
        const bounds = (await el.boundingBox())!;
        expect(bounds.x).toBeGreaterThanOrEqual(box.x);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(box.x + box.width);
    }
    expect(await panel.evaluate(el =>
        [el, ...el.querySelectorAll("section, .search-options")]
            .every(node => node.scrollWidth <= node.clientWidth && node.scrollLeft === 0)
    )).toBe(true);
    await expectPointerTarget(input);
    await expectPointerTarget(close);
    await close.click();
    await expect(panel).toBeHidden();
}

for (const [width, height] of [[320, 568], [390, 844], [1280, 800]]) {
    test.describe(`Chromium viewport ${width} × ${height}`, () => {
        test.use({ viewport: { width, height } });
        test("regular editor", async ({ page }, info) => {
            await TestHelpers.seedProjectAndNavigate(page, info, ["First line"]);
            await checkPanel(page, width, height);
        });
        test("demo editor", async ({ page }) => {
            await page.goto("/demo/Tasks%20and%20Habits");
            await expect(page.locator(".item-text").filter({ hasText: "Inline checkboxes can also" })).toBeVisible();
            await checkPanel(page, width, height);
        });
    });
}

test("Find and Replace preserve the current project match across independent toggles", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["Orbit first", "Orbit second", "orbit third", "Orbital"]);
    const url = page.url();
    await page.getByTestId("search-toggle-button").click();
    const panel = page.getByTestId("search-panel");
    const query = panel.getByTestId("search-input");
    const options = panel.getByLabel("Search options");
    const replace = panel.getByLabel("Toggle Replace");
    await expect(query).toBeFocused();
    await replace.click();
    await panel.getByLabel("Scope").selectOption("project");
    await panel.getByLabel("Case Sensitive").check();
    await panel.getByLabel("Whole Word").check();
    await query.fill("Orbit");
    await panel.getByTestId("search-button").click();
    // Sibling traversal is unordered. Start on a known item in either ordering.
    await panel.getByTestId("search-result-button").filter({ hasText: "Orbit first" }).click();
    const active = page.locator(".active-search-item").filter({ has: page.locator(".search-highlight") });
    await expect(active).toContainText("Orbit first");
    await panel.getByText("Next").click();
    await expect(active).toContainText("Orbit second");
    for (const [index, button] of [replace, options, replace, options].entries()) {
        await button.click();
        await expect(replace).toHaveAttribute("aria-expanded", String(index < 2));
        await expect(options).toHaveAttribute("aria-expanded", String(index === 0 || index === 3));
        await expect(query).toHaveValue("Orbit");
        await expect(panel.getByTestId("search-results-hits")).toHaveText("Hits: 2");
        await expect(panel.locator("[aria-current=true]")).toContainText("Orbit second");
        await expect(active).toContainText("Orbit second");
    }
    await expect(panel.getByLabel("Scope")).toHaveValue("project");
    await expect(panel.getByLabel("Case Sensitive")).toBeChecked();
    await expect(panel.getByLabel("Whole Word")).toBeChecked();
    await expect(panel.getByTestId("replace-input")).toBeHidden();
    await panel.getByText("Previous").click();
    await expect(active).toContainText("Orbit first");
    await expect(page).toHaveURL(url);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page.getByTestId("search-toggle-button").click();
    await expect(panel.getByTestId("replace-input")).toBeInViewport({ ratio: 1 });
    await expect(query).toHaveValue("Orbit");
});

test("long results scroll vertically while the query and close stay reachable", async ({ page }, info) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await TestHelpers.seedProjectAndNavigate(page, info,
        Array.from({ length: 12 }, (_, i) => `Token${i}${"x".repeat(72)}`));
    await page.getByRole("button", { name: "Page actions", exact: true }).click();
    await page.getByTestId("search-toggle-button").click();
    const panel = page.getByTestId("search-panel");
    const query = panel.getByTestId("search-input");
    await expectPointerTarget(query);
    await expect(panel.getByTestId("replace-input")).toBeVisible();
    await expect(panel.getByLabel("Scope")).toBeVisible();
    await query.fill("Token");
    await panel.getByTestId("search-button").click();
    await expect(panel.getByTestId("search-result-button")).toHaveCount(12);
    const last = panel.getByTestId("search-result-button").last();
    await last.scrollIntoViewIfNeeded();
    await expectPointerTarget(last);
    expect(await panel.locator("section").evaluate(el => el.scrollTop > 0 && el.scrollWidth === el.clientWidth)).toBe(
        true,
    );
    await expectPointerTarget(query);
    await expectPointerTarget(panel.getByLabel("Close Search Panel"));
});
