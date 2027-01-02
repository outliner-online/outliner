import { afterEach, expect, it, vi } from "vitest";
import { userManager } from "../auth/UserManager";
import { isOnPrem } from "./deployment";
import { openRouteProjectById } from "./routeProject";

const { acquireClientByProjectId } = vi.hoisted(() => ({ acquireClientByProjectId: vi.fn() }));
vi.mock("./yjsService.svelte", () => ({ acquireClientByProjectId, getAuthorizedClientByProjectTitle: vi.fn() }));
vi.mock("./demoInit", () => ({ initializeDemoProject: vi.fn(), releaseDemoProject: vi.fn() }));
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    acquireClientByProjectId.mockReset();
});

it.each([403, 404, 200])("opens the exact saved project room only after a grant (HTTP %s)", async status => {
    vi.spyOn(userManager, "getCurrentUser").mockReturnValue({ id: "owner", name: "Owner" });
    if (!isOnPrem) {
        vi.spyOn(userManager, "auth", "get").mockReturnValue({
            currentUser: { getIdToken: async () => "fixture-token" },
        } as unknown as typeof userManager.auth);
    }
    const fetchDirectory = vi.fn(async (url: string) => {
        if (url === "/api/deployment") return Response.json({ deploymentMode: "onprem" });
        if (status === 200) return Response.json({ projectId: "saved-project-id", title: "Renamed project" });
        return new Response(undefined, { status });
    });
    vi.stubGlobal("fetch", fetchDirectory);

    await expect(openRouteProjectById("saved-project-id", () => false)).resolves.toBeUndefined();
    expect(fetchDirectory.mock.calls.map(([url]) => url).filter(url => url.includes("/projects")))
        .toEqual([expect.stringMatching(/\/api\/projects\/saved-project-id$/)]);
    expect(acquireClientByProjectId.mock.calls).toEqual(status === 200 ? [["saved-project-id"]] : []);
});
