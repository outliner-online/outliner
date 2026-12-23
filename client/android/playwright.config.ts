import { defineConfig } from "@playwright/test";

// Deliberately outside client/e2e. Requires a dedicated AVD in either mode.
export default defineConfig({
    testMatch: "search-ime.android.ts",
    workers: 1,
    retries: 0,
    timeout: 360_000,
    expect: { timeout: 45_000 },
    outputDir: "../../logs/android-search/" + Date.now(),
    preserveOutput: "always",
    reporter: "list",
});
