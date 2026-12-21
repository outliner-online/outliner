import type { Page } from "@playwright/test";

/** The phone layout keeps its direct insertion buttons. */
export async function openInsert(page: Page) {
    if (await page.evaluate(() => matchMedia("(min-width: 769px)").matches)) {
        await page.getByRole("button", { name: "+ Insert", exact: true }).click();
    }
}
