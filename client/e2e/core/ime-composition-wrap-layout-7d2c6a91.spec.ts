import "../utils/registerAfterEachSnapshot";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
registerCoverageHooks();
/** @feature IME-7d2c6a91
 *  Source: docs/client-features/ime-composition-wraps-with-item-7d2c6a91.yaml
 */
import { expect, test } from "@playwright/test";
import { activateItemByText, canonicalTexts, itemText, nativeIme } from "../utils/imeProxyHelpers";
import { expectWrappedComposition, localCursors, readWrappedComposition } from "../utils/imeWrapHelpers";
import { TestHelpers } from "../utils/testHelpers";

test.use({ viewport: { width: 420, height: 700 } });

test("right-edge preedit uses the remaining first row then full continuation rows", async ({ page }, testInfo) => {
    const original = "あいうえお".repeat(20);
    await TestHelpers.seedProjectAndNavigate(page, testInfo, [original]);
    const id = await activateItemByText(page, original);
    const initial = await readWrappedComposition(page, id);
    const firstRow = initial.rows[0];
    const offset = firstRow.end - 1;
    // Ordinary keys place the caret before the final glyph on the first visual row.
    await page.keyboard.press("Home");
    for (let index = 0; index < offset; index++) await page.keyboard.press("ArrowRight");
    await expect.poll(() => localCursors(page)).toEqual([{ itemId: id, offset }]);
    const session = await nativeIme(page);
    for (const reading of ["日本語", "長い日本語の未確定入力".repeat(9), "短い入力"]) {
        await session.compose(reading);
        await expect.poll(() => itemText(page, id)).toBe(original.slice(0, offset) + reading + original.slice(offset));
        await expect.poll(async () => (await readWrappedComposition(page, id)).wrap).toBe("soft");
        const layout = await readWrappedComposition(page, id);
        expectWrappedComposition(layout);
        expect(layout.value).toBe(await itemText(page, id));
        expect(layout.value).not.toContain("\n");
        expect(layout.rows.length).toBeGreaterThan(2);
        expect(layout.native.height).toBeCloseTo(layout.body.height, 0);
        expect(layout.scroll.height).toBeGreaterThan(layout.rowHeight * 2);
        for (const row of layout.rows.slice(1, -1)) {
            expect(Math.abs(row.left - layout.body.left)).toBeLessThanOrEqual(1);
            expect(row.right - row.left).toBeGreaterThan(layout.body.width * 0.85);
        }
    }
    // Preserve a rendered artifact of native preedit paint, not just matching DOM strings.
    await testInfo.attach("readable-wrapped-native-preedit", {
        body: await page.screenshot(),
        contentType: "image/png",
    });
    const beforeCommit = await readWrappedComposition(page, id);
    await session.commit("短い入力");
    await expect.poll(() => itemText(page, id)).toBe(original.slice(0, offset) + "短い入力" + original.slice(offset));
    const afterCommit = await readWrappedComposition(page, id);
    expect(afterCommit.rows).toEqual(beforeCommit.rows);
    expect((await canonicalTexts(page)).filter(text => text.includes("短い入力"))).toHaveLength(1);
});

test("empty items and active formatting share native text metrics during growth and shrink",
    async ({ page }, testInfo) => {
        await TestHelpers.seedProjectAndNavigate(page, testInfo, ["seed", "[[Bold]] [/ italic] `code` [Page]"]);
        for (const seed of ["seed", "[[Bold]] [/ italic] `code` [Page]"]) {
            const id = await activateItemByText(page, seed === "seed" ? seed : "Bold");
            await page.keyboard.press("End");
            if (seed === "seed") {
                for (let index = 0; index < seed.length; index++) await page.keyboard.press("Backspace");
            }
            const prefix = seed === "seed" ? "" : seed;
            if (!prefix) {
                const idle = await readWrappedComposition(page, id);
                expect(idle.focused).toBe(true);
                expect(idle.native.height).toBe(idle.rowHeight);
                expect(idle.native.top).toBe(idle.body.top);
            }
            const session = await nativeIme(page);
            for (const reading of ["に", "日本語の入力を続けます".repeat(7), "日本"]) {
                await session.compose(reading);
                await expect.poll(() => itemText(page, id)).toBe(prefix + reading);
                expectWrappedComposition(await readWrappedComposition(page, id));
            }
            await session.cancel();
            await expect.poll(() => itemText(page, id)).toBe(prefix);
        }
    });
