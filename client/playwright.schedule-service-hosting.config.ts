import { defineConfig } from "@playwright/test";

const hostingOrigin = process.env.SCHEDULE_HOSTING_ORIGIN;
if (!hostingOrigin) throw new Error("SCHEDULE_HOSTING_ORIGIN must be supplied by the validated CI entry point");

export default defineConfig({
    testDir: "./e2e/hosting-schedule",
    testMatch: "sch-service-hosting-contract-4d23a6b8.spec.ts",
    timeout: 30000,
    workers: 1,
    retries: 0,
    use: { baseURL: hostingOrigin, headless: true, trace: "off", screenshot: "off", video: "off" },
    reporter: "list",
});
