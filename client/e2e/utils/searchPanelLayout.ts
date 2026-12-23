import { expect, type Locator, type Page } from "@playwright/test";

export async function expectPointerTarget(control: Locator) {
    await expect(control).toBeInViewport({ ratio: 1 });
    expect(await control.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
}

export async function checkPanel(page: Page, width: number, height: number) {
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
