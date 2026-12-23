import { expect, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { SqlEditorHelper } from "../utils/sqlEditorHelpers";
import { TestHelpers } from "../utils/testHelpers";

registerCoverageHooks();

test("the outline leaves browser Find and history shortcuts unhandled", async ({ page }, info) => {
    await TestHelpers.seedProjectAndNavigate(page, info, ["Keyboard ownership"]);
    await page.locator(".item-text").filter({ hasText: "Keyboard ownership" }).click();
    // Keep the trusted events to inspect cancellation after all handlers have run.
    const events = await page.evaluateHandle(() => {
        const keys: KeyboardEvent[] = [];
        globalThis.addEventListener("keydown", event => {
            if (event.ctrlKey && ["f", "h"].includes(event.key)) keys.push(event);
        }, { capture: true, passive: true });
        return keys;
    });
    await page.keyboard.press("Control+f");
    await page.keyboard.press("Control+h");
    expect(await events.evaluate(keys => keys.map(e => [e.key, e.isTrusted, e.defaultPrevented])))
        .toEqual([["f", true, false], ["h", true, false]]);
    await expect(page.getByTestId("search-panel")).toBeHidden();
});

test("Monaco keeps its own Find widget inside the demo editor", async ({ page }) => {
    await page.goto("/demo/Recurring%20Tasks");
    const view = page.getByTestId("yjs-table-view").filter({
        has: page.getByTestId("yjs-table-name").getByText("Routine Occurrences", { exact: true }),
    }).first();
    await view.getByTestId("yjs-table-toggle-ui").click();
    const editor = new SqlEditorHelper(view.getByTestId("yjs-table-query-input"));
    await editor.waitForReady();
    await editor.focus();
    await page.keyboard.press("Control+f");
    await expect(editor.root.locator(".find-widget .find-part").getByRole("textbox")).toBeFocused();
    await expect(page.getByTestId("search-panel")).toBeHidden();
});
