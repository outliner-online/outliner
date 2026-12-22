import { expect, test } from "@playwright/test";
import { openInsert } from "../utils/pageCommands";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { createProject, login, stackFor } from "./helpers";
import type { OnPremProductionStack } from "./onpremProductionStack";
registerCoverageHooks();

test.describe("production on-premises workspace", () => {
    let stack: OnPremProductionStack;
    test.beforeAll(async ({ browserName: _browserName }, testInfo) => {
        stack = stackFor(testInfo);
        await stack.start();
    });
    test.afterAll(async () => stack.stop());

    test("uses password sessions and canonical project registration, outline, reload, and rename", async ({ page }) => {
        const cloudRequests: string[] = [];
        page.on("request", request => {
            if (/googleapis\.com|firebaseio\.com|google-analytics\.com/.test(request.url())) {
                cloudRequests.push(request.url());
            }
        });
        await login(page, stack, "wrong password");
        await expect(page.getByText("Incorrect password")).toBeVisible();

        await login(page, stack);
        await expect(page.locator("select.project-select option", { hasText: "No available projects" })).toHaveCount(1);
        const title = `Local-${Date.now()}`;
        await createProject(page, title);

        await page.getByRole("button", { name: "+ New page", exact: true }).click();
        await page.getByLabel("New page name").fill("Inbox");
        await page.getByRole("button", { name: "Create new page" }).click();
        await expect(page).toHaveURL(new RegExp(`/${encodeURIComponent(title)}/Inbox$`));
        await openInsert(page);
        await page.getByTestId("add-item-button").click();
        const firstItem = page.getByTestId("outliner-base").locator(".outliner-item[data-item-id]").nth(1);
        await firstItem.click();
        await page.keyboard.type("Persistent outline");
        await page.keyboard.press("Enter");
        await page.keyboard.type("Nested item");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(5_000); // Allow the real websocket provider to persist both edits before reload.

        await page.reload();
        await expect(page.getByText("Persistent outline")).toBeVisible();
        await expect(page.getByText("Nested item")).toBeVisible();
        await openInsert(page);
        await expect(page.getByTestId("add-item-button")).toBeVisible();
        await expect(page.getByRole("button", { name: "Add Image" })).toHaveCount(0);
        await page.getByRole("button", { name: "Page actions", exact: true }).click();
        await expect(page.getByRole("link", { name: "Schedule", exact: true })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Add new scheduled SQL" })).toHaveCount(0);

        await page.goto(`${stack.origin}/${encodeURIComponent(title)}/-/settings`);
        await page.getByLabel("Project Title").fill(`  ${title}-renamed  `);
        await page.getByRole("button", { name: "Save Changes" }).click();
        await expect(page).toHaveURL(new RegExp(`${encodeURIComponent(title)}-renamed/-/settings$`));
        await page.goto(stack.origin);
        await expect(page.locator("select.project-select option", { hasText: `${title}-renamed` })).toHaveCount(1);
        expect(cloudRequests).toEqual([]);
    });
});
