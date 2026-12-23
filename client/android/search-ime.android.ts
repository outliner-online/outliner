import { chromium, expect, test } from "@playwright/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { TestHelpers } from "../e2e/utils/testHelpers";
import { observeScreen, observeTouchesAndInput } from "./evidence";
import { nativeTaps } from "./native-tap";

test("REQ-009: Android Chrome, real keyboard, two targets and both dismissal states", async () => {
    const info = test.info();
    console.log("Evidence directory", info.outputDir);
    const driver = process.env.ANDROID_IME_MODE ?? (process.env.CI ? undefined : "manual");
    assert(driver === "manual" || driver === "auto", "Expected ANDROID_IME_MODE=manual or auto");
    const serial = process.env.ANDROID_SERIAL;
    assert(serial && /^emulator-\d+$/.test(serial), "Set ANDROID_SERIAL to the dedicated running Android Emulator");
    const adb = (...args: string[]) =>
        execFileSync("adb", ["-s", serial, ...args], { timeout: 20000, maxBuffer: 16 << 20 });
    const shell = (...args: string[]) => adb("shell", ...args).toString().trim();
    assert.equal(shell("getprop", "ro.kernel.qemu"), "1");
    const record = (data: object) =>
        appendFileSync(info.outputPath("run.jsonl"),
            JSON.stringify({ time: new Date().toISOString(), ...data }) + "\n");
    const git = (...args: string[]) => execFileSync("git", args).toString().trim();
    record({
        driver,
        runnerImage: process.env.ImageOS,
        runnerVersion: process.env.ImageVersion,
        head: git("rev-parse", "HEAD"),
        changes: git("status", "--porcelain"),
        serial,
        android: shell("getprop", "ro.build.version.release"),
        fingerprint: shell("getprop", "ro.build.fingerprint"),
        ime: shell("settings", "get", "secure", "default_input_method"),
    });
    const tap = driver === "auto" ? nativeTaps(adb, name => info.outputPath(name), record) : undefined;
    const reversed: number[] = [];
    const port = adb("forward", "tcp:0", "localabstract:chrome_devtools_remote").toString().trim();
    try {
        const endpoint = "http://127.0.0.1:" + port;
        const version = await (await fetch(endpoint + "/json/version")).json();
        assert.equal(version["Android-Package"], "com.android.chrome");
        record({ chrome: version.Browser });
        for (const n of [7090, 7091, 7093, 57000, 57070, 58080, 59099, 59200]) {
            adb("reverse", "--no-rebind", "tcp:" + n, "tcp:" + n);
            reversed.push(n);
        }
        const browser = await chromium.connectOverCDP(endpoint);
        try {
            const pages = browser.contexts()[0].pages();
            assert.equal(pages.length, 1, "Use one fresh tab on a dedicated AVD");
            const page = pages[0];
            assert.match(page.url(), /^(about:blank|chrome[^:]*:\/\/newtab.*)$/);
            const lines = ["sun north", "sun south"];
            process.env.VITE_FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:59099";
            process.env.VITE_YJS_API_URL = "http://127.0.0.1:7093";
            const { projectName, pageName } = await TestHelpers.seedProjectAndNavigate(page, info, lines, undefined, {
                doNotNavigate: true,
            });
            const url = "http://127.0.0.1:7090/" + [projectName, pageName].map(encodeURIComponent).join("/")
                + "?isTest=true";
            await page.goto(url);
            for (const line of lines) await expect(page.locator(".item-text").filter({ hasText: line })).toBeVisible();
            const panel = page.getByTestId("search-panel");
            const query = panel.getByTestId("search-input");
            const { active, imeState, capture } = observeScreen(page, url, info, adb, record);
            for (const mode of ["visible", "hidden"]) {
                // A new page load starts a second empty query without injecting text or simulated deletion.
                if (tap && mode === "hidden") {
                    await page.reload();
                    for (const line of lines) {
                        await expect(page.locator(".item-text").filter({ hasText: line })).toBeVisible();
                    }
                }
                const evidence = await observeTouchesAndInput(page);
                if (tap) {
                    await expect(page.getByRole("button", { name: "Page actions", exact: true })).toBeVisible();
                    tap("Page actions", false);
                    await expect(page.getByTestId("search-toggle-button")).toBeVisible();
                    tap("Find and Replace", false);
                    await expect(panel).toBeVisible();
                    if (imeState() === "false") {
                        await expect(query).toBeVisible();
                        tap("Search", false);
                    }
                } else {
                    console.log(mode,
                        "Start recording. Open Page actions → Find and Replace, tap query and erase any old text.");
                }
                await expect(query).toBeFocused();
                await expect(query).toHaveValue("");
                await capture(mode + "-open", true);
                for (const [letter, prefix] of [["s", "s"], ["u", "su"], ["n", "sun"]] as const) {
                    if (tap) {
                        await expect(query).toBeFocused();
                        tap(letter, true);
                    } else console.log("Tap the IME key", letter);
                    await expect(query).toHaveValue(prefix);
                    await capture(mode + "-" + prefix, true);
                }
                await expect(panel.getByTestId("search-results-hits")).toHaveText("Hits: 2");
                await expect(active).toHaveCount(1);
                const start = (await active.innerText()).trim();
                expect(lines).toContain(start);
                for (const direction of ["Next", "Previous"] as const) {
                    if (tap) tap(direction, true);
                    else console.log("Tap", direction);
                    await expect(active).toHaveText(direction === "Next" ? lines.find(line => line !== start)! : start);
                    await capture(mode + "-" + direction, true);
                }
                const visibleHeight = await capture(mode + "-keyboard", true);
                let closingHeight = visibleHeight;
                if (mode === "hidden") {
                    if (tap) shell("input", "keyevent", "KEYCODE_BACK");
                    else console.log("Hide the keyboard with Android Back. Leave the panel open.");
                    await expect.poll(() => page.evaluate(() => window.visualViewport!.height))
                        .toBeGreaterThan(visibleHeight);
                    closingHeight = await capture(mode + "-before-close", false);
                }
                if (tap) tap("Close Search Panel", mode === "visible");
                else console.log("Tap × now.");
                await expect(panel).toBeHidden();
                const { taps, inputs } = await evidence.jsonValue();
                record({ mode, taps, inputs });
                if (tap) expect(inputs.filter((value, i) => value !== inputs[i - 1])).toEqual(["s", "su", "sun"]);
                expect(taps.map(tap => tap.control)).toEqual(["Next", "Previous", "×"]);
                expect(taps[2].height).toBeCloseTo(closingHeight, 0);
                await capture(mode + "-closed", false);
                if (!tap) {
                    console.log("Stop and save this recording. Verify the key taps and close state in the video.");
                }
            }
        } finally {
            await browser.close();
        }
    } finally {
        adb("forward", "--remove", "tcp:" + port);
        for (const n of reversed) adb("reverse", "--remove", "tcp:" + n);
    }
});
