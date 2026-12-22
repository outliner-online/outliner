import { expect, test as base } from "@playwright/test";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";

// Workers share the demo room. A manual reset deletes every visitor page,
// including a newly renamed one between its route update and the reload.
// Reserve only the destructive/reset-sensitive tests, within this run.
export const test = base.extend({
    page: async ({ page }, use, info) => {
        const lock = join(info.project.outputDir, "demo-mutation.lock");
        await mkdir(info.project.outputDir, { recursive: true });
        await expect.poll(async () => {
            try {
                await mkdir(lock);
                return true;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
                return false;
            }
        }, { message: "Wait for exclusive access to the shared demo" }).toBe(true);
        try {
            await use(page);
        } finally {
            await rmdir(lock);
        }
    },
});
