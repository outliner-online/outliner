import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
    testDir: "./e2e/compose-onprem",
    reporter: process.env.COMPOSE_CI_PROGRESS ? [["list"], ["../scripts/ci/compose-reporter.cjs"]] : undefined,
    fullyParallel: false,
    workers: 1,
    retries: 0,
    timeout: 180_000,
    expect: { timeout: 30_000 },
    use: {
        ...devices["Desktop Chrome"],
        headless: true,
        launchOptions: { executablePath: process.env.COMPOSE_CHROMIUM_EXECUTABLE },
        trace: "retain-on-failure",
    },
});
