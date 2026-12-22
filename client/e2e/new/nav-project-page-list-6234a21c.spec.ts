import { expect, type Page } from "@playwright/test";
import { regularProject, test } from "../utils/projectListFixture";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();

test.use({ viewport: { width: 1280, height: 800 } });

function titles(page: Page) {
    return page.getByRole("list", { name: "Pages", exact: true }).locator("a .truncate.font-medium");
}

for (const kind of ["demo", "regular"]) {
    test(`${kind} list focuses, cancels, ignores IME and opens one page even on duplicate submission`, async ({ page, isolated }) => {
        const project = kind === "demo" ? "demo" : await regularProject(page, isolated);
        const path = "/" + encodeURIComponent(project);
        await page.goto(path);
        const start = page.getByRole("button", { name: "+ New page", exact: true });
        const input = page.getByLabel("New page name");
        const toolbar = page.getByTestId("main-toolbar");
        const commands = ["Add Database to page", "Undo", "Redo"];
        await expect(titles(page).first()).toBeVisible();
        await expect(page.getByRole("heading", { name: "Pages", exact: true })).toBeVisible();
        await expect(start).toBeVisible();
        await expect(input).toHaveCount(0);
        await expect(page.getByLabel("Create new page")).toHaveCount(0);
        for (const name of ["Add Database", ...commands]) {
            await expect(toolbar.getByRole("button", { name, exact: true })).toHaveCount(0);
        }
        if (kind === "regular") {
            await expect(page.getByText("Demo management")).toHaveCount(0);
            await expect(page.getByTestId("demo-reset-button")).toHaveCount(0);
        }
        const original = await titles(page).allTextContents();
        await start.click();
        await expect(input).toBeFocused();
        await input.fill("Cancelled");
        await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
        await expect(input).toBeFocused();
        await input.press("Escape");
        await expect(start).toBeFocused();
        await expect(input).toHaveCount(0);
        await expect(titles(page)).toHaveText(original);

        const title = "Alpha";
        for (const submission of ["first", "duplicate"]) {
            await test.step(submission, async () => {
                await start.click();
                await input.fill(title);
                await input.press("Enter");
                await expect(page).toHaveURL(path + "/" + title);
                for (const name of commands) {
                    await expect(toolbar.getByRole("button", { name, exact: true })).toBeVisible();
                }
                await expect(page.getByTestId("outliner-base")).toBeVisible();
                await page.getByTestId("toolbar-project-name").click();
                await expect(page).toHaveURL(path);
                await expect(titles(page)).toHaveCount(original.length + 1);
                await expect(titles(page).filter({ hasText: /^Alpha$/ })).toHaveCount(1);
            });
        }
        if (kind === "regular") {
            await start.click();
            await input.fill("Revoked");
            await page.locator(".auth-section button.logout-btn").click();
            await expect(input).toHaveCount(0);
            await expect(start).toHaveCount(0);
            await expect(page.getByLabel("Create new page")).toHaveCount(0);
        }
    });
}

test("View applies title order and list layout in two clicks each and restores both after reload", async ({ page, isolated }) => {
    expect(isolated.port).toBeGreaterThan(0);
    await page.goto("/demo");
    const list = page.getByRole("list", { name: "Pages", exact: true });
    const view = page.locator("summary").filter({ hasText: "View ·" });
    await expect(titles(page).first()).toBeVisible();
    await expect(view).toHaveText("View · Modified · Grid");
    await expect(list).toHaveCSS("display", "grid");
    const initial = await titles(page).allInnerTexts();
    const sorted = [...initial].sort((a, b) => a.localeCompare(b));
    expect(initial).not.toEqual(sorted);
    await view.click();
    await page.getByRole("button", { name: "Title", exact: true }).click();
    await expect(view).toHaveText("View · Title · Grid");
    await expect(titles(page)).toHaveText(sorted);
    await view.click();
    await page.getByRole("button", { name: "List view" }).click();
    const assertList = async () => {
        await expect(view).toHaveText("View · Title · List");
        await expect(list).toHaveCSS("display", "flex");
        await expect(list).toHaveCSS("flex-direction", "column");
        await expect(titles(page)).toHaveText(sorted);
    };
    await assertList();
    await page.reload();
    await assertList();
    await view.click();
    await page.getByRole("button", { name: "Grid view" }).click();
    await expect(list).toHaveCSS("display", "grid");
});
