import type { Page } from "@playwright/test";

/** Insertion commands live in the page actions sheet on phones. */
export async function openInsert(page: Page) {
    if (await page.evaluate(() => matchMedia("(min-width: 769px)").matches)) {
        await page.getByRole("button", { name: "+ Insert", exact: true }).click();
    } else {
        await page.getByRole("button", { name: "Page actions", exact: true }).click();
    }
}

export async function openPageSchedule(page: Page) {
    await page.getByRole("button", { name: "Page actions", exact: true }).click();
    await page.getByRole("link", { name: "Schedule", exact: true }).click();
}
