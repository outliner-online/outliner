import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature MOB-0003
 *  Title   : Mobile Bottom Action Toolbar
 *  Source  : docs/client-features.yaml
 */
import { expect, test } from "@playwright/test";
import { TestHelpers } from "../utils/testHelpers";
import { TreeValidator } from "../utils/treeValidation";

test.use({ hasTouch: true, viewport: { width: 375, height: 700 } });

test("MOB-0003 Add creates siblings and a child of the tapped item", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["One", "Two"]);
    const bar = page.getByTestId("mobile-action-toolbar");
    const children = async () => (await TreeValidator.getTreeData(page)).items[0].items;
    const target = (await children())[1].id;
    const item = page.locator(`[data-item-id="${target}"].outliner-item .item-text`);
    for (const title of ["Insert Above", "Insert Below", "New Child"]) {
        await item.tap();
        await bar.getByTitle("Add", { exact: true }).tap();
        await bar.getByTitle(title).tap();
        await expect(page.locator(".global-textarea")).toBeFocused();
    }
    await expect.poll(async () => (await children()).map((i: { text: string; }) => i.text)).toEqual(["One", "", "Two",
        ""]);
    await expect.poll(async () => (await children())[2].items).toHaveLength(1);
    expect((await children())[2].id).toBe(target);
});
