import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, expect, it, vi } from "vitest";
import { Project } from "../../../schema/app-schema";
import { projectStore } from "../../../stores/projectStore.svelte";
import { store } from "../../../stores/store.svelte";
import { yjsStore } from "../../../stores/yjsStore.svelte";
import { setPage } from "../../../tests/mocks/appState.svelte";
import Page from "./+page.svelte";

const admission = vi.hoisted(() => ({
    open: vi.fn(),
    directory: [] as { projectId: string; title: string; }[],
    directoryFailure: false,
}));

// Substitute the router state and the network-backed project admission boundaries.
vi.mock("$app/state", () => import("../../../tests/mocks/appState.svelte"));
vi.mock("$app/navigation", () => ({ goto: vi.fn(), afterNavigate: vi.fn(), beforeNavigate: vi.fn() }));
vi.mock("../../../lib/yjsService.svelte", async importOriginal => ({
    ...await importOriginal<typeof import("../../../lib/yjsService.svelte")>(),
    getAuthorizedClientByProjectTitle: admission.open,
}));
vi.mock("../../../services/projectDirectoryService", () => ({
    listAccessibleProjects: async () => {
        if (admission.directoryFailure) throw new Error("Directory fetch failed");
        return admission.directory;
    },
}));
vi.mock("../../../auth/UserManager", () => ({
    userManager: { getCurrentUser: () => ({ id: "owner", uid: "owner" }), addEventListener: () => () => {} },
}));
vi.mock("../../../components/AuthComponent.svelte", () => import("../../../tests/fixtures/AuthComponentProbe.svelte"));

afterEach(() => {
    cleanup();
    store.currentPage = undefined;
    store.project = undefined;
    yjsStore.yjsClient = undefined;
    projectStore.reset();
    admission.directoryFailure = false;
    admission.open.mockReset();
});

it("keeps the embedded page withdrawn through a failed directory reload and remounts it after readmission", async () => {
    const project = Project.createInstance("Private Project");
    project.addPage("Tasks", "owner");
    const descriptor = { projectId: project.ydoc.guid, title: "Private Project" };
    admission.directory = [descriptor];
    admission.open.mockResolvedValue({ containerId: descriptor.projectId, getProject: () => project, project });
    await projectStore.refresh();
    setPage({ params: { project: descriptor.title, page: "Tasks" }, url: "/Private%20Project/Tasks" });
    render(Page);
    try {
        const original = await screen.findByTestId("outliner-base");
        await waitFor(() => expect(store.currentPage?.text.toString()).toBe("Tasks"));
        expect(yjsStore.syncError).toBeNull();

        admission.directory = [{ projectId: "other-project", title: descriptor.title }];
        await projectStore.refresh();
        await waitFor(() => expect(original).not.toBeInTheDocument());
        expect(screen.getByText("Project access unavailable.")).toBeVisible();
        expect(yjsStore.syncError).toBeNull();

        admission.directoryFailure = true;
        await expect(projectStore.refresh()).rejects.toThrow("Directory fetch failed");
        expect(projectStore.isLoaded).toBe(false);
        await waitFor(() => expect(screen.getByText("Project access unavailable.")).toBeVisible());
        expect(screen.queryByTestId("outliner-base")).toBeNull();
        expect(admission.open).toHaveBeenCalledTimes(1);

        admission.directoryFailure = false;
        admission.directory = [descriptor];
        await projectStore.refresh();
        const fresh = await screen.findByTestId("outliner-base");
        expect(fresh).not.toBe(original);
        await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(2));
        expect(store.currentPage?.text.toString()).toBe("Tasks");
    } finally {
        cleanup();
        project.ydoc.destroy();
    }
});

it("keeps the revoked outliner unmounted while another admitted project waits for its page", async () => {
    const alpha = Project.createInstance("Alpha");
    const beta = Project.createInstance("Beta");
    alpha.addPage("Source", "owner").items.addNode("owner").updateText("Revoked content");
    const alphaDescriptor = { projectId: alpha.ydoc.guid, title: "Alpha" };
    const betaDescriptor = { projectId: beta.ydoc.guid, title: "Beta" };
    admission.directory = [alphaDescriptor, betaDescriptor];
    admission.open.mockImplementation(async (title: string) => {
        const project = title === "Alpha" ? alpha : beta;
        return { containerId: project.ydoc.guid, getProject: () => project, project };
    });
    await projectStore.refresh();
    setPage({ params: { project: "Alpha", page: "Source" }, url: "/Alpha/Source" });
    render(Page);
    try {
        await screen.findByText("Revoked content");
        const revokedView = screen.getByTestId("outliner-base");
        admission.directory = [betaDescriptor];
        await projectStore.refresh();
        await waitFor(() => expect(revokedView).not.toBeInTheDocument());

        setPage({ params: { project: "Beta", page: "Destination" }, url: "/Beta/Destination" });
        await waitFor(() => expect(store.project?.ydoc).toBe(beta.ydoc));
        expect(store.currentPage?.ydoc).toBe(alpha.ydoc);
        expect(screen.queryByTestId("outliner-base")).toBeNull();
        expect(screen.queryByText("Revoked content")).toBeNull();
        expect(screen.getByText("Loading Page...")).toBeVisible();

        beta.addPage("Destination", "owner").items.addNode("owner").updateText("Authorized content");
        expect(await screen.findByText("Authorized content")).toBeVisible();
        expect(store.currentPage?.ydoc).toBe(beta.ydoc);
        expect(screen.queryByText("Loading Page...")).toBeNull();
        expect(screen.queryByText("Revoked content")).toBeNull();
    } finally {
        cleanup();
        alpha.ydoc.destroy();
        beta.ydoc.destroy();
    }
});
