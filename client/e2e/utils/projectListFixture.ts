import { expect, type Page, test as base } from "@playwright/test";
import { CatalogBrowserServer } from "./catalogBrowserServer";
import { configureCatalogPage } from "./catalogBrowserUi";
import { SeedClient } from "./seedClient";
import { TestHelpers } from "./testHelpers";

// Each test owns a real Hocuspocus server with a private persistence directory.
// Capture the client's HTTP request before forwarding it to that same server.
export const test = base.extend<{ isolated: CatalogBrowserServer; }>({
    isolated: async ({ page, baseURL }, use, info) => {
        expect(["localhost", "127.0.0.1"]).toContain(new URL(baseURL!).hostname);
        const server = await CatalogBrowserServer.start(info);
        try {
            await configureCatalogPage(page, server.port);
            await page.context().route(/\/api\/(seed-demo|projects)\b/, async route => {
                const { pathname, search } = new URL(route.request().url());
                const response = await route.fetch({ url: `http://127.0.0.1:${server.port}${pathname}${search}` });
                await route.fulfill({ response });
            });
            await use(server);
        } finally {
            await server.close();
        }
    },
});

export async function regularProject(page: Page, server: CatalogBrowserServer) {
    const title = `List ${crypto.randomUUID()}`;
    const pageName = "Zebra";
    await server.request("seed", {
        token: await TestHelpers.getTestAuthToken(),
        projectId: SeedClient.stableIdFromTitle(title),
        title,
        pageName,
    });
    await TestHelpers.seedProjectAndNavigate(page, test.info(), [], undefined, {
        projectName: title,
        pageName,
        skipSeed: true,
        ws: "force",
    });
    return title;
}

export async function openReset(page: Page) {
    await page.getByText("Demo management", { exact: true }).click();
    await page.getByTestId("demo-reset-button").click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    return dialog;
}
