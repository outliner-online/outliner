import { goto } from "$app/navigation";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Doc } from "yjs";
import { bindRoomScope, roomScope, sessionRevocationKey } from "../../auth/accountScope";
import { saveProjectSnapshot } from "../../lib/projectSnapshot";
import { projectRoomPath } from "../../lib/yjs/roomPath";
import { Project } from "../../schema/app-schema";
import { store } from "../../stores/store.svelte";
import { yjsStore } from "../../stores/yjsStore.svelte";
import { YjsClient } from "../../yjs/YjsClient";
import ImportExportView from "./ImportExportView.svelte";

// Synthetic auth store and delayed client acquisition. The session generation,
// import/export functions, Svelte event handlers and Yjs projects are real.
const fixture = vi.hoisted(() => ({
    id: "alice",
    listeners: new Set<(result: { user: { id: string; }; }) => void>(),
    open: vi.fn(),
}));
vi.mock("../../auth/UserManager", () => ({
    userManager: {
        getCurrentUser: () => ({ id: fixture.id }),
        addEventListener(listener: (result: { user: { id: string; }; }) => void) {
            fixture.listeners.add(listener);
            return () => fixture.listeners.delete(listener);
        },
    },
}));
vi.mock("../../services", async () => ({
    ...await import("../../services/importExportService"),
    getYjsClientByProjectTitle: fixture.open,
}));
// Observe route commits without mounting the SvelteKit router.
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));

function selectAccount(id: string) {
    fixture.id = id;
    for (const listener of [...fixture.listeners]) listener({ user: { id } });
}

function mountView() {
    return render(ImportExportView, { projectName: "Shared" });
}

async function submit(title: string) {
    await fireEvent.change(screen.getByTestId("import-format-select"), { target: { value: "markdown" } });
    await fireEvent.input(screen.getByTestId("import-input"), { target: { value: "- " + title } });
    await fireEvent.click(screen.getByRole("button", { name: "Import" }));
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    fixture.open.mockResolvedValue(undefined);
    selectAccount("alice");
    store.project = Project.createInstance("Shared");
});
afterEach(() => {
    cleanup();
    yjsStore.yjsClient = undefined;
    store.project = undefined;
    vi.useRealTimers();
});

// Even when the route title happens to be a room ID, it cannot replace a missing client.
it.each(["Shared", "room-42"])("requires the current client to identify snapshot room %s", async projectId => {
    const project = Project.fromDoc(new Doc({ guid: projectId }));
    project.title = "Shared";
    bindRoomScope(project.ydoc, roomScope("alice", projectRoomPath(projectId)));
    project.addPage(`Saved in ${projectId}`, "alice");
    saveProjectSnapshot(project);
    project.items.removeAt(0);
    store.project = project;

    mountView();
    const exportButton = screen.getByRole("button", { name: "Export Markdown" });
    await fireEvent.click(exportButton);
    expect(yjsStore.currentProjectId).toBeNull();
    expect(store.project).toBe(project);
    expect(screen.getByTestId("export-output")).toHaveValue("");

    yjsStore.yjsClient = new YjsClient({ projectId, clientId: "client", project });
    await fireEvent.click(exportButton);
    expect(screen.getByTestId("export-output")).toHaveValue(`- Saved in ${projectId}`);
});

it("clears retained text and rejects a pending import after switching away and back", async () => {
    mountView();
    await submit("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    expect(screen.getByTestId("export-output")).toHaveValue("- Alice");
    await fireEvent.input(screen.getByTestId("import-input"), { target: { value: "- pending" } });
    const previous = store.project!;
    selectAccount("bob");
    await tick();
    expect(screen.getByTestId("export-output")).toHaveValue("");
    expect(screen.getByTestId("import-input")).toHaveValue("");
    await submit("Bob");
    expect(store.project).toBeUndefined();
    expect(previous.items.length).toBe(1);
    selectAccount("alice");
    store.project = previous;
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.currentPage).toBeUndefined();
    expect(goto).not.toHaveBeenCalled();

    selectAccount("bob");
    store.project = Project.createInstance("Shared");
    await submit("Eligible");
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.currentPage?.text.toString()).toBe("Eligible");
    expect(goto).toHaveBeenCalledExactlyOnceWith("/Shared/Eligible");
});

it("blocks work before another tab's storage event and clears the view while auth still reports Alice", async () => {
    const key = sessionRevocationKey("alice");
    const pending = Promise.withResolvers<unknown>();
    fixture.open.mockReturnValueOnce(pending.promise);
    mountView();
    await submit("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    expect(screen.getByTestId("export-output")).toHaveValue("- Alice");
    const previous = store.project!;
    try {
        localStorage.setItem(key, crypto.randomUUID());
        await submit("Blocked");
        expect(previous.items.length).toBe(1);
        await vi.advanceTimersByTimeAsync(2000);
        expect(store.currentPage).toBeUndefined();
        expect(goto).not.toHaveBeenCalled();

        window.dispatchEvent(new StorageEvent("storage", { key }));
        pending.resolve({ containerId: "old", getProject: () => previous });
        await pending.promise;
        await tick();
        expect(screen.getByTestId("export-output")).toHaveValue("");
        expect(screen.getByTestId("import-input")).toHaveValue("");
        expect(store.project).toBeUndefined();
        expect(yjsStore.yjsClient).toBeUndefined();
    } finally {
        selectAccount("bob");
        localStorage.removeItem(key);
    }
});

it("does not select a page or navigate after destruction", async () => {
    const view = mountView();
    await submit("Alice");
    expect(store.project?.items.length).toBe(1);
    view.unmount();
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.currentPage).toBeUndefined();
    expect(goto).not.toHaveBeenCalled();
});

it.each(["switch", "destroy"])("ignores a client arriving after %s", async transition => {
    const pending = Promise.withResolvers<unknown>();
    fixture.open.mockReturnValueOnce(pending.promise);
    const previous = store.project;
    const view = mountView();
    expect(fixture.open).toHaveBeenCalledWith("Shared");
    if (transition === "switch") selectAccount("bob");
    else view.unmount();
    const next = Project.createInstance("Shared");
    store.project = next;
    pending.resolve({ containerId: "old", getProject: () => previous });
    await pending.promise;
    await tick();
    expect(yjsStore.yjsClient).toBeUndefined();
    expect(store.project).toBe(next);
    expect(store.currentPage).toBeUndefined();
    expect(goto).not.toHaveBeenCalled();
});
