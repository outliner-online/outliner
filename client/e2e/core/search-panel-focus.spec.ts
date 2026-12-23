import { checkPanel, expectPointerTarget } from "../utils/searchPanelLayout";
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

for (const [title, line, term = "Orbit"] of [
    ["Next and Previous move the text target within one formatted item", "[[Orbit]] & Orbit"],
    ["Next and Previous track nested bold and italic hits", "[[Orbit [/ Orbit]]]"],
    ["Next and Previous track hits after a literal entity", "&lt; Orbit Orbit"],
    ["Next and Previous track both URL schemes", "[[Links]] https://one.example https://two.example", "ttps"],
]) {
    test(title, async ({ page }, info) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await TestHelpers.seedProjectAndNavigate(page, info, ["Other item", line]);
        await page.locator(".item-text").filter({ hasText: "Other item" }).click();
        if (line.includes("[/")) await expect(page.locator(".item-text strong em")).toHaveText("Orbit");
        if (term === "ttps") {
            await expect(page.locator(".item-text a")).toHaveText(["https://one.example", "https://two.example"]);
        }
        const url = page.url();
        await page.getByRole("button", { name: "Page actions", exact: true }).click();
        await page.getByTestId("search-toggle-button").click();
        const panel = page.getByTestId("search-panel");
        const query = panel.getByTestId("search-input");
        await query.fill(term);
        await expect(panel.getByTestId("search-results-hits")).toHaveText("Hits: 2");
        const hits = page.locator(".item-text .search-highlight");
        for (const [step, direction] of ["", "Next", "Previous"].entries()) {
            if (direction) await panel.getByText(direction, { exact: true }).click();
            await expect(query).toBeFocused();
            await expect(query).toHaveValue(term);
            await expect(hits).toHaveText([term, term]);
            const current = page.locator('.item-text .search-highlight[aria-current="true"]');
            await expect(current).toBeVisible();
            await expect(current).toHaveCSS("outline-style", "solid");
            await expect.poll(() =>
                hits.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-current") === "true"))
            )
                .toEqual(step === 1 ? [false, true] : [true, false]);
        }
        await expect(page).toHaveURL(url);
    });
}

test("a hidden URL hit never claims the visible link label", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["Other item", "[https://example.com/Orbit Orbit]"]);
    await page.locator(".item-text").filter({ hasText: "Other item" }).click();
    await page.getByTestId("search-toggle-button").click();
    const panel = page.getByTestId("search-panel");
    await panel.getByTestId("search-input").fill("Orbit");
    await expect(panel.getByTestId("search-results-hits")).toHaveText("Hits: 2");
    const label = page.locator('.item-text a[href="https://example.com/Orbit"] .search-highlight');
    for (const [step, direction] of ["", "Next", "Previous"].entries()) {
        if (direction) await panel.getByText(direction, { exact: true }).click();
        await expect(panel.locator(".search-match-position")).toHaveText(`Match ${step === 1 ? 2 : 1} of 2`);
        await expect(label).toHaveText("Orbit");
        if (step === 1) await expect(label).toHaveAttribute("aria-current", "true");
        else await expect(label).not.toHaveAttribute("aria-current", "true");
    }
});
