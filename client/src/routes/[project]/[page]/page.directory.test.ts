import { goto } from "$app/navigation";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Project } from "../../../schema/app-schema";
import { projectStore } from "../../../stores/projectStore.svelte";
import { store } from "../../../stores/store.svelte";
import { yjsStore } from "../../../stores/yjsStore.svelte";
import { setPage } from "../../../tests/mocks/appState.svelte";
import Page from "./+page.svelte";

type Directory = { projectId: string; title: string; }[];
const admission = vi.hoisted(() => ({
    open: vi.fn(),
    directory: [] as Directory,
    pendingDirectory: undefined as { response: Promise<Directory>; onRead: () => void; } | undefined,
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
        const pending = admission.pendingDirectory;
        if (!pending) return admission.directory;
        admission.pendingDirectory = undefined;
        pending.onRead();
        return pending.response;
    },
}));
vi.mock("../../../auth/UserManager", () => ({
    userManager: { getCurrentUser: () => ({ id: "owner", uid: "owner" }), addEventListener: () => () => {} },
}));
vi.mock("../../../components/AuthComponent.svelte", () => import("../../../tests/fixtures/AuthComponentProbe.svelte"));

async function startHeldDirectoryRefresh(response: Promise<Directory>) {
    const started = Promise.withResolvers<void>();
    admission.pendingDirectory = { response, onRead: started.resolve };
    const refresh = projectStore.refresh();
    // The cloud path loads the default project preference before reading the directory.
    await started.promise;
    return { refresh };
}

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    store.currentPage = undefined;
    store.project = undefined;
    yjsStore.yjsClient = undefined;
    projectStore.reset();
    admission.directoryFailure = false;
    admission.pendingDirectory = undefined;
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
    admission.directory = [alphaDescriptor];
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
        admission.directory = [];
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

        // The route grant was newer than the cached directory when navigation started.
        // A later successful list can still revoke it.
        await projectStore.refresh();
        await waitFor(() => expect(screen.queryByTestId("outliner-base")).toBeNull());
        admission.directory = [betaDescriptor];
        await projectStore.refresh();
        expect(await screen.findByText("Authorized content")).toBeVisible();
    } finally {
        cleanup();
        alpha.ydoc.destroy();
        beta.ydoc.destroy();
    }
});

it("renders an empty admitted outliner for a missing page and opens the newly created page", async () => {
    const project = Project.createInstance("Project");
    const original = project.addPage("Existing", "owner");
    original.items.addNode("owner").updateText("Old page content");
    admission.directory = [{ projectId: project.ydoc.guid, title: project.title }];
    admission.open.mockResolvedValue({ containerId: project.ydoc.guid, getProject: () => project, project });
    await projectStore.refresh();
    store.project = project;
    store.currentPage = original;
    setPage({ params: { project: "Project", page: "New page" }, url: "/Project/New%20page" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(Page);
    try {
        await vi.advanceTimersByTimeAsync(16000);
        expect(screen.getByRole("heading", { name: "Page not found" })).toBeVisible();
        expect(screen.getByTestId("outliner-base")).toBeVisible();
        expect(screen.queryByText("Old page content")).toBeNull();
        expect(Array.from(project.items, item => item.text.toString())).toEqual(["Existing"]);

        await fireEvent.click(screen.getByRole("button", { name: "Create Page" }));
        expect(store.currentPage?.text.toString()).toBe("New page");
        expect(store.currentPage?.ydoc).toBe(project.ydoc);
        expect(screen.getByTestId("outliner-base").querySelector(".page-title-content")).toHaveTextContent("New page");
    } finally {
        cleanup();
        project.ydoc.destroy();
    }
});

it("discards an older grant while navigation loads a different project", async () => {
    const alpha = Project.createInstance("Alpha");
    alpha.addPage("Destination", "owner").items.addNode("owner").updateText("Private Alpha content");
    const client = { containerId: alpha.ydoc.guid, getProject: () => alpha, project: alpha };
    const alphaGrant = Promise.withResolvers<typeof client>();
    const betaGrant = Promise.withResolvers<undefined>();
    const repeatedBetaGrant = Promise.withResolvers<undefined>();
    admission.directory = [{ projectId: alpha.ydoc.guid, title: "Alpha" }];
    admission.open.mockImplementation((title: string) => title === "Alpha" ? alphaGrant.promise : betaGrant.promise);
    await projectStore.refresh();
    setPage({ params: { project: "Alpha", page: "Source" }, url: "/Alpha/Source" });
    render(Page);
    try {
        await waitFor(() => expect(admission.open).toHaveBeenCalledWith("Alpha", expect.any(AbortSignal)));
        setPage({ params: { project: "Beta", page: "Destination" }, url: "/Beta/Destination" });
        await waitFor(() => expect(admission.open).toHaveBeenCalledWith("Beta", expect.any(AbortSignal)));

        alphaGrant.resolve(client);
        await alphaGrant.promise;
        await waitFor(() => expect(screen.getByText("Loading Page...")).toBeVisible());
        expect(store.project).toBeUndefined();
        expect(screen.queryByText("Private Alpha content")).toBeNull();
        expect(screen.queryByRole("button", { name: "Create Page" })).toBeNull();

        betaGrant.resolve(undefined);
        expect(await screen.findByText('Project "Beta" could not be loaded.')).toBeVisible();
        expect(screen.queryByTestId("outliner-base")).toBeNull();

        setPage({ params: { project: "Alpha", page: "Destination" }, url: "/Alpha/Destination" });
        expect(await screen.findByText("Private Alpha content")).toBeVisible();
        expect(store.currentPage?.ydoc).toBe(alpha.ydoc);
        expect(screen.queryByText('Project "Beta" could not be loaded.')).toBeNull();

        admission.open.mockReturnValueOnce(repeatedBetaGrant.promise);
        setPage({ params: { project: "Beta", page: "Destination" }, url: "/Beta/Destination" });
        await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(4));
        expect(screen.getByText("Loading Page...")).toBeVisible();
        expect(screen.queryByText("Private Alpha content")).toBeNull();

        setPage({ params: { project: "Alpha", page: "Destination" }, url: "/Alpha/Destination" });
        expect(await screen.findByText("Private Alpha content")).toBeVisible();
        repeatedBetaGrant.resolve(undefined);
        await repeatedBetaGrant.promise;
        expect(screen.queryByText('Project "Beta" could not be loaded.')).toBeNull();
        expect(screen.getByText("Private Alpha content")).toBeVisible();
    } finally {
        alphaGrant.resolve(client);
        betaGrant.resolve(undefined);
        repeatedBetaGrant.resolve(undefined);
        cleanup();
        alpha.ydoc.destroy();
    }
});

it.each(["with", "without"])("opens a late-synced page %s a previous page in the store", async previous => {
    const project = Project.createInstance("Project");
    const peer = new Y.Doc();
    admission.directory = [{ projectId: project.ydoc.guid, title: project.title }];
    admission.open.mockResolvedValue({ containerId: project.ydoc.guid, getProject: () => project, project });
    await projectStore.refresh();
    if (previous === "with") {
        const page = project.addPage("Existing", "owner");
        store.project = project;
        store.currentPage = page;
    }
    setPage({ params: { project: "Project", page: "Synced page" }, url: "/Project/Synced%20page" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(Page);
    try {
        await vi.advanceTimersByTimeAsync(16000);
        expect(screen.getByRole("heading", { name: "Page not found" })).toBeVisible();

        Y.applyUpdate(peer, Y.encodeStateAsUpdate(project.ydoc));
        const synced = Project.fromDoc(peer).addPage("Synced page", "peer");
        synced.items.addNode("peer").updateText("Late peer content");
        Y.applyUpdate(project.ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(project.ydoc)));
        await vi.advanceTimersByTimeAsync(0);
        expect(screen.getByText("Late peer content")).toBeVisible();
        expect(store.currentPage?.id).toBe(synced.id);
        expect(screen.queryByRole("button", { name: "Create Page" })).toBeNull();
        expect(admission.open).toHaveBeenCalledTimes(1);
    } finally {
        cleanup();
        peer.destroy();
        project.ydoc.destroy();
    }
});

it("withdraws cached page actions after a denied grant and checks again on return", async () => {
    const project = Project.createInstance("Private");
    const item = project.addPage("Tasks", "owner").items.addNode("owner");
    item.updateText("Original task");
    project.addPage("Other", "owner");
    const grant = { containerId: project.ydoc.guid, getProject: () => project, project };
    const denial = Promise.withResolvers<undefined>();
    const readmission = Promise.withResolvers<typeof grant>();
    admission.directory = [{ projectId: grant.containerId, title: project.title }];
    admission.open.mockResolvedValueOnce(grant).mockReturnValueOnce(denial.promise).mockReturnValue(
        readmission.promise,
    );
    await projectStore.refresh();
    const openTasks = () => setPage({ params: { project: "Private", page: "Tasks" }, url: "/Private/Tasks" });
    openTasks();
    render(Page);
    async function prepareReplace() {
        await fireEvent.click(await screen.findByTestId("search-toggle-button"));
        await fireEvent.input(screen.getByTestId("search-input"), { target: { value: "Original" } });
        await fireEvent.click(screen.getByTestId("search-button"));
        expect(screen.getByTestId("search-results-hits")).toHaveTextContent("Hits: 1");
        await fireEvent.input(screen.getByTestId("replace-input"), { target: { value: "Updated" } });
    }
    try {
        await screen.findByText("Original task");
        await prepareReplace();
        setPage({ params: { project: "Private", page: "Other" }, url: "/Private/Other" });
        await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(2));
        const whilePending = screen.queryByTestId("replace-button");
        if (whilePending) await fireEvent.click(whilePending);
        expect(item.text.toString()).toBe("Original task");
        expect(screen.queryByTestId("outliner-base")).toBeNull();
        expect(screen.queryByTestId("search-panel")).toBeNull();
        expect(screen.getByText("Loading Page...")).toBeVisible();

        denial.resolve(undefined);
        expect(await screen.findByText('Project "Private" could not be loaded.')).toBeVisible();

        const staleReplace = screen.queryByTestId("replace-button");
        if (staleReplace) await fireEvent.click(staleReplace);
        expect(item.text.toString()).toBe("Original task");
        expect(screen.queryByTestId("search-panel")).toBeNull();

        openTasks();
        await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(3));
        expect(screen.queryByTestId("outliner-base")).toBeNull();
        expect(screen.getByText("Loading Page...")).toBeVisible();

        readmission.resolve(grant);
        await screen.findByText("Original task");
        await prepareReplace();
        await fireEvent.click(screen.getByTestId("replace-button"));
        expect(item.text.toString()).toBe("Updated task");
    } finally {
        denial.resolve(undefined);
        readmission.resolve(grant);
        cleanup();
        project.ydoc.destroy();
    }
});

it("keeps the mounted outliner when the URL follows the open page's rename", async () => {
    const project = Project.createInstance("Private");
    const openPage = project.addPage("Tasks", "owner");
    const grant = { containerId: project.ydoc.guid, getProject: () => project, project };
    admission.directory = [{ projectId: grant.containerId, title: project.title }];
    admission.open.mockResolvedValue(grant);
    vi.mocked(goto).mockClear();
    await projectStore.refresh();
    setPage({ params: { project: "Private", page: "Tasks" }, url: "/Private/Tasks" });
    render(Page);
    try {
        const outliner = await screen.findByTestId("outliner-base");
        openPage.updateText("Renamed");
        await waitFor(() => expect(goto).toHaveBeenCalledWith("/Private/Renamed", { replace: true, reset: false }));
        setPage({ params: { project: "Private", page: "Renamed" }, url: "/Private/Renamed" });
        await tick();
        expect(screen.getByTestId("outliner-base")).toBe(outliner);
        expect(store.currentPage?.key).toBe(openPage.key);
        expect(admission.open).toHaveBeenCalledTimes(1);
    } finally {
        cleanup();
        project.ydoc.destroy();
    }
});

it("keeps a new route grant through an older directory omission and honors a later request", async () => {
    const project = Project.createInstance("Private");
    project.addPage("Tasks", "owner");
    const grant = { containerId: project.ydoc.guid, getProject: () => project, project };
    admission.directory = [{ projectId: grant.containerId, title: project.title }];
    await projectStore.refresh();

    const earlierList = Promise.withResolvers<Directory>();
    const { refresh: earlierRefresh } = await startHeldDirectoryRefresh(earlierList.promise);
    const confirmation = Promise.withResolvers<typeof grant>();
    admission.open.mockResolvedValueOnce(grant).mockReturnValue(confirmation.promise);
    setPage({ params: { project: "Private", page: "Tasks" }, url: "/Private/Tasks" });
    render(Page);
    try {
        const outliner = await screen.findByTestId("outliner-base");
        earlierList.resolve([]);
        await earlierRefresh;
        await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(2));
        expect(projectStore.projects).toEqual([]);
        expect(outliner).not.toBeInTheDocument();
        expect(screen.queryByTestId("outliner-base")).toBeNull();
        expect(screen.queryByRole("button", { name: "Create Page" })).toBeNull();
        expect(screen.getByText("Loading Page...")).toBeVisible();

        confirmation.resolve(grant);
        const confirmed = await screen.findByTestId("outliner-base");
        expect(admission.open).toHaveBeenCalledTimes(2);

        admission.directory = [];
        await projectStore.refresh();
        await waitFor(() => expect(confirmed).not.toBeInTheDocument());
        expect(screen.getByText("Project access unavailable.")).toBeVisible();
        expect(admission.open).toHaveBeenCalledTimes(2);
    } finally {
        confirmation.resolve(grant);
        earlierList.resolve([]);
        await earlierRefresh;
        cleanup();
        project.ydoc.destroy();
    }
});

it.each([
    ["before", "after"],
    ["after", "after"],
    ["before", "during"],
] as const)("rechecks a grant when the directory request starts %s its lookup and access is restored %s denial",
    async (order, restoration) => {
        const project = Project.createInstance("Private");
        project.addPage("Tasks", "owner");
        const grant = { containerId: project.ydoc.guid, getProject: () => project, project };
        const lookup = Promise.withResolvers<typeof grant>();
        const confirmation = Promise.withResolvers<undefined>();
        const readmission = Promise.withResolvers<typeof grant>();
        const conflictingList = Promise.withResolvers<Directory>();
        admission.directory = [{ projectId: grant.containerId, title: project.title }];
        await projectStore.refresh();
        const earlier = order === "before" ? await startHeldDirectoryRefresh(conflictingList.promise) : undefined;
        admission.open.mockReturnValueOnce(lookup.promise).mockReturnValueOnce(confirmation.promise)
            .mockReturnValue(readmission.promise);
        const previousProject = store.project;
        setPage({ params: { project: "Private", page: "Tasks" }, url: "/Private/Tasks" });
        render(Page);
        async function restoreAccess() {
            admission.directory = [{ projectId: grant.containerId, title: project.title }];
            await projectStore.refresh();
        }
        try {
            await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(1));
            const { refresh: directoryRefresh } = earlier ?? await startHeldDirectoryRefresh(conflictingList.promise);
            conflictingList.resolve([]);
            await directoryRefresh;
            lookup.resolve(grant);

            await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(2));
            expect(screen.getByText("Loading Page...")).toBeVisible();
            expect(screen.queryByTestId("outliner-base")).toBeNull();
            expect(screen.queryByRole("button", { name: "Create Page" })).toBeNull();
            expect(store.project).toBe(previousProject);

            if (restoration === "during") {
                await restoreAccess();
                await tick();
                expect(admission.open).toHaveBeenCalledTimes(2);
                expect(screen.queryByTestId("outliner-base")).toBeNull();
            }
            confirmation.resolve(undefined);
            if (restoration === "after") {
                expect(await screen.findByText("Project access unavailable.")).toBeVisible();
                expect(screen.queryByTestId("outliner-base")).toBeNull();
                expect(admission.open).toHaveBeenCalledTimes(2);
                await restoreAccess();
            }

            await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(3));
            expect(screen.getByText("Loading Page...")).toBeVisible();
            expect(screen.queryByTestId("outliner-base")).toBeNull();
            expect(screen.queryByRole("button", { name: "Create Page" })).toBeNull();

            readmission.resolve(grant);
            expect(await screen.findByTestId("outliner-base")).toBeVisible();
            expect(admission.open).toHaveBeenCalledTimes(3);
        } finally {
            conflictingList.resolve([]);
            lookup.resolve(grant);
            confirmation.resolve(undefined);
            readmission.resolve(grant);
            cleanup();
            project.ydoc.destroy();
        }
    });

it.each(["grant", "denial"])("rechecks a discarded directory omission once and honors the fresh %s", async result => {
    const project = Project.createInstance("Private");
    project.addPage("Tasks", "owner");
    const grant = { containerId: project.ydoc.guid, getProject: () => project, project };
    const descriptor = { projectId: grant.containerId, title: project.title };
    const recheck = Promise.withResolvers<typeof grant | undefined>();
    const readmission = Promise.withResolvers<typeof grant>();
    const olderList = Promise.withResolvers<Directory>();
    admission.directory = [descriptor];
    await projectStore.refresh();
    admission.open.mockResolvedValueOnce(grant).mockReturnValueOnce(recheck.promise).mockReturnValue(
        readmission.promise,
    );
    setPage({ params: { project: "Private", page: "Tasks" }, url: "/Private/Tasks" });
    render(Page);
    try {
        const outliner = await screen.findByTestId("outliner-base");

        const { refresh: earlierRefresh } = await startHeldDirectoryRefresh(olderList.promise);
        await projectStore.refresh();
        const winningSnapshot = projectStore.directoryRevision;
        expect(admission.open).toHaveBeenCalledTimes(1);

        olderList.resolve([]);
        await earlierRefresh;
        await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(2));
        expect(projectStore.directoryRevision).toBe(winningSnapshot);
        expect(projectStore.projects.map(project => project.id)).toEqual([grant.containerId]);
        expect(outliner).not.toBeInTheDocument();
        expect(screen.queryByTestId("outliner-base")).toBeNull();

        recheck.resolve(result === "grant" ? grant : undefined);
        if (result === "grant") {
            expect(await screen.findByTestId("outliner-base")).toBeVisible();
        } else {
            expect(await screen.findByText("Project access unavailable.")).toBeVisible();
            expect(screen.queryByTestId("outliner-base")).toBeNull();
        }
        expect(admission.open).toHaveBeenCalledTimes(2);

        await projectStore.refresh();
        if (result === "denial") {
            await waitFor(() => expect(admission.open).toHaveBeenCalledTimes(3));
            expect(screen.queryByTestId("outliner-base")).toBeNull();
            readmission.resolve(grant);
            expect(await screen.findByTestId("outliner-base")).toBeVisible();
        }
        expect(admission.open).toHaveBeenCalledTimes(result === "denial" ? 3 : 2);
    } finally {
        olderList.resolve([]);
        recheck.resolve(undefined);
        readmission.resolve(grant);
        cleanup();
        project.ydoc.destroy();
    }
});
