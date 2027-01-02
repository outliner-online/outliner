/** @feature SQL-6308ab1e */
import { expect, type Route, test } from "@playwright/test";
import { registerCoverageHooks } from "../utils/registerCoverageHooks";
import { enableRefresh, mountRefreshProbe } from "../utils/selectRefreshAuthority";

registerCoverageHooks();

for (
    const [kind, embedded] of [
        ["calendar", false],
        ["kanban", false],
        ["grid", true],
        ["calendar", true],
        ["kanban", true],
    ] as const
) {
    const placement = embedded ? "embedded" : "standalone";
    test(`directory revocation stops a held ${placement} ${kind} refresh before room denial`,
        async ({ page }, info) => {
            const { projectName } = await mountRefreshProbe(page, info);
            const id = await page.evaluate(([kind, embedded]) => (globalThis as any).refreshProbe.seed(kind, embedded),
                [kind, embedded] as const);
            if (!embedded) {
                await page.evaluate(path => (globalThis as any).refreshProbe.goto(path),
                    `/${encodeURIComponent(projectName)}/-/${kind}s/${id}`);
            }
            const controls = page.getByTestId("select-refresh");
            const surfaces = { grid: "yjs-table-view", calendar: "calendar-view", kanban: "kanban-board" };
            const view = page.getByTestId(surfaces[kind]);
            const signedIn = page.getByRole("button", { name: "Logout", exact: true });
            await enableRefresh(page);
            await expect(signedIn).toBeVisible();
            await page.clock.fastForward(1000);
            await page.evaluate(() => (globalThis as any).refreshProbe.hold = true);
            await controls.getByRole("button", { name: "Refresh now" }).click();
            await expect.poll(() => page.evaluate(() => Boolean((globalThis as any).refreshProbe.release))).toBe(true);
            await expect(controls).toContainText("Loading");

            const baseline = await page.evaluate(() => {
                const root = globalThis as any;
                const directory = root.__PROJECT_STORE__;
                const projectId = root.__YJS_STORE__.currentProjectId as string;
                if (
                    !directory.isLoaded
                    || !directory.projects.some((project: { id: string; }) => project.id === projectId)
                ) {
                    throw new Error("The admitted project is absent from the directory");
                }
                return {
                    projectId,
                    snapshot: directory.directorySnapshotOrder as number,
                    count: root.refreshProbe.runs.length,
                    held: root.refreshProbe.runs.at(-1) as string,
                    writes: root.refreshProbe.writes,
                };
            });
            const refreshDirectory = () =>
                page.evaluate(async projectId => {
                    const directory = (globalThis as any).__PROJECT_STORE__;
                    await directory.refresh();
                    return {
                        snapshot: directory.directorySnapshotOrder as number,
                        listed: directory.projects.some((project: { id: string; }) =>
                            project.id === projectId
                        ) as boolean,
                    };
                }, baseline.projectId);
            // Change only the directory response. Production refresh publishes its request order.
            const directoryUrl = "**/api/projects";
            const omitProject = async (route: Route) => {
                if (route.request().method() !== "GET") return route.fallback();
                const response = await route.fetch();
                if (!response.ok()) return route.fulfill({ response });
                const listing = await response.json() as { projects: { projectId: string; }[]; };
                const headers = response.headers();
                delete headers["content-length"];
                delete headers["content-encoding"];
                await route.fulfill({
                    response,
                    headers,
                    json: {
                        ...listing,
                        projects: listing.projects.filter(project => project.projectId !== baseline.projectId),
                    },
                });
            };
            await page.route(directoryUrl, omitProject);
            let revoked: Awaited<ReturnType<typeof refreshDirectory>>;
            try {
                revoked = await refreshDirectory();
                expect(revoked.snapshot).toBeGreaterThan(baseline.snapshot);
                expect(revoked.listed).toBe(false);
                await expect(page.getByText("Project access unavailable", { exact: false })).toBeVisible();
                await expect(view).toHaveCount(0);
                await expect(signedIn).toBeVisible();
                await page.evaluate(() => (globalThis as any).refreshProbe.release());
                await page.clock.fastForward(31000);
                expect(await page.evaluate(() => (globalThis as any).__YJS_STORE__.syncError)).not.toBe("denied");
                expect(await page.evaluate(() => (globalThis as any).refreshProbe.runs.length)).toBe(baseline.count);
                expect(await page.evaluate(() => (globalThis as any).refreshProbe.writes)).toBe(baseline.writes);
                await expect(page.getByText(baseline.held, { exact: true })).toHaveCount(0);
            } finally {
                await page.unroute(directoryUrl, omitProject);
            }

            const restored = await refreshDirectory();
            expect(restored.snapshot).toBeGreaterThan(revoked.snapshot);
            expect(restored.listed).toBe(true);
            await expect(controls.locator("time")).toBeVisible({ timeout: 30000 });
            await expect(controls).toContainText("Auto refresh 10s");
            await expect(view.getByText(/^refresh-initial-/).first()).toBeVisible();
            await expect(page.getByText(baseline.held, { exact: true })).toHaveCount(0);
            await expect.poll(() => page.evaluate(() => (globalThis as any).refreshProbe.runs.length))
                .toBeGreaterThan(baseline.count);
        });
}
