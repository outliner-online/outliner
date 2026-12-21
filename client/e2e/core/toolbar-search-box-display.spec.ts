import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature TOO-0001
 *  Title   : Toolbar SearchBox Display Feature
 *  Source  : manual test
 */
import { expect, test } from "@playwright/test";
import { TestHelpers } from "../utils/testHelpers";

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
        const projectName = await page.getByTestId("toolbar-project-name").innerText();
        await TestHelpers.seedProjectDataOnly(page, null, ["Destination body"], {
            projectName,
            pageName: "Destination",
        });
        await page.reload();
        await TestHelpers.waitForAppReady(page);
        const input = page.getByTestId("main-toolbar").getByRole("combobox", { name: "Search pages" });
        await input.fill("Destination");
        await expect(input).toHaveValue("Destination");
        await page.locator(".page-search-box button").filter({ hasText: "Destination" }).click();
        await expect(page).toHaveURL(/\/Destination(?:\?|$)/);
        await expect(page.locator(".outliner-item.page-title")).toContainText("Destination");
        await expect(page.getByTestId("search-panel")).toBeHidden();
    });
});
