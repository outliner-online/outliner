import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature TOO-0001
 *  Title   : Toolbar SearchBox Display Feature
 *  Source  : manual test
 */
import { expect, test } from "@playwright/test";
import { TestHelpers } from "../utils/testHelpers";
import { expectSearchLayouts, measureSearchLayout, seedDestination } from "../utils/toolbarSearchLayout";

test.describe("TOO-0001: Toolbar SearchBox Display Feature", () => {
    test.beforeEach(async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo);
    });

    test("Toolbar is fixed at the top", async ({ page }) => {
        // Verify that the toolbar is displayed
        // Select the client-side mounted toolbar, not the SSR shell toolbar
        // The second element is the client-side toolbar
        const toolbar = page.getByTestId("main-toolbar").last();
        await expect(toolbar).toBeVisible();

        // Verify that the toolbar is in a fixed position
        const toolbarStyles = await toolbar.evaluate((el) => {
            const styles = globalThis.getComputedStyle(el);
            return {
                position: styles.position,
                top: styles.top,
                zIndex: styles.zIndex,
            };
        });

        expect(toolbarStyles.position).toBe("fixed");
        expect(toolbarStyles.top).toBe("0px");
        expect(parseInt(toolbarStyles.zIndex)).toBeGreaterThan(999);
    });

    test("SearchBox is displayed within the toolbar", async ({ page }) => {
        // Verify that the SearchBox is displayed
        const searchBox = page.locator(".page-search-box");
        await expect(searchBox).toBeVisible();

        // Verify that the SearchBox is inside the toolbar
        // Select the client-side mounted toolbar, not the SSR shell toolbar
        // The second element is the client-side toolbar
        const toolbar = page.getByTestId("main-toolbar").last();
        const searchBoxInToolbar = toolbar.locator(".page-search-box");
        await expect(searchBoxInToolbar).toBeVisible();
    });

    test("Main content is displayed below the toolbar", async ({ page }) => {
        // Verify that the main content is displayed
        // Select the client-side mounted main-content, not the SSR shell main-content
        // The second element is the client-side main-content
        const mainContent = page.locator(".main-content").last();
        await expect(mainContent).toBeVisible();

        // Verify that padding is applied to the main content
        const mainContentStyles = await mainContent.evaluate((el) => {
            const styles = globalThis.getComputedStyle(el);
            return {
                paddingTop: styles.paddingTop,
            };
        });

        // Verify that 4rem = 64px padding is applied
        expect(parseInt(mainContentStyles.paddingTop)).toBeGreaterThanOrEqual(60);
    });

    test("Search pages navigates to a different page without opening Find and Replace", async ({ page }) => {
        await seedDestination(page);
        const input = page.getByTestId("main-toolbar").getByRole("combobox", { name: "Search pages" });
        await input.fill("Destination");
        await expect(input).toHaveValue("Destination");
        await page.locator(".page-search-box button").filter({ hasText: "Destination" }).click();
        await expect(page).toHaveURL(/\/Destination(?:\?|$)/);
        await expect(page.locator(".outliner-item.page-title")).toContainText("Destination");
        await expect(page.getByTestId("search-panel")).toBeHidden();
    });

    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
        test.describe(`Search at ${viewport.width}px`, () => {
            test.use({ viewport, deviceScaleFactor: 1 });

            test("The no-results dropdown keeps toolbar geometry stable", async ({ page }, testInfo) => {
                await seedDestination(page);
                const toolbar = page.getByTestId("main-toolbar").last();
                const project = toolbar.getByTestId("toolbar-project-name");
                const search = toolbar.getByRole("search");
                const input = search.getByRole("combobox", { name: "Search pages" });
                const clear = search.getByRole("button", { name: "Clear search" });
                const list = search.getByRole("listbox");
                const destination = list.getByRole("option").filter({ hasText: "Destination" });
                const status = search.getByRole("status");
                const absent = "Destination-missing-6298";
                await expect(project).toBeVisible();
                await expect(input).toBeVisible();

                async function match() {
                    await input.fill("Destination");
                    await expect(input).toHaveValue("Destination");
                    await expect(destination).toBeVisible();
                    await expect(destination).toHaveText("Destination");
                    await expect(status).toBeHidden();
                    return measureSearchLayout(toolbar);
                }

                // Start each miss from a confirmed hit so the old list must disappear after debounce.
                async function noResults() {
                    await expect(input).toBeFocused();
                    await expect(input).toHaveValue(absent);
                    await expect(list).toBeHidden();
                    await expect(status).toHaveText("No results found");
                    await expect(status).toBeVisible();
                    await expect(status).toBeInViewport({ ratio: 1 });
                    const layout = await measureSearchLayout(toolbar);
                    expect(layout.status).toBeDefined();
                    return layout;
                }

                const matching = await match();
                expect(matching.viewport).toEqual(viewport);
                await input.fill(absent);
                const missing = await noResults();
                const recovered = await match();
                await input.fill(absent);
                const repeated = await noResults();
                await project.focus();
                await expect(project).toBeFocused();
                await expect(input).toHaveValue(absent);
                await expect(status).toBeHidden();
                const blurred = await measureSearchLayout(toolbar);
                await input.focus();
                const refocused = await noResults();
                await clear.click();
                await expect(input).toBeFocused();
                await expect(input).toHaveValue("");
                await expect(clear).toBeHidden();
                await expect(status).toBeHidden();
                await expect(list).toBeHidden();
                const cleared = await measureSearchLayout(toolbar);

                const states = { matching, missing, recovered, repeated, blurred, refocused, cleared };
                await expectSearchLayouts(testInfo, states);

                await match();
                await destination.getByRole("button").click();
                await expect(page).toHaveURL(/\/Destination(?:\?|$)/);
                await expect(page.locator(".outliner-item.page-title")).toContainText("Destination");
            });
        });
    }
});
