import { expect, it } from "vitest";
import { bindRoomScope, roomScope } from "../../../auth/accountScope";
import { loadProjectSnapshot, saveProjectSnapshot } from "../../../lib/projectSnapshot";
import { projectRoomPath } from "../../../lib/yjs/roomPath";
import { Project } from "../../../schema/app-schema";
import { store } from "../../../stores/store.svelte";

it("keeps a delayed snapshot and queued page update out of the next account", async () => {
    const project = Project.createInstance("Shared");
    const id = project.ydoc.guid;
    bindRoomScope(project.ydoc, roomScope("alice", projectRoomPath(id)));
    store.project = project;
    store.currentPage = project.addPage("pending", "author");
    store.project = undefined;
    await Promise.resolve();
    saveProjectSnapshot(project);
    expect(store.currentPage).toBeUndefined();
    expect(store.pages.current).toBeUndefined();
    expect(loadProjectSnapshot("Shared", id, "bob")).toBeNull();
    expect(loadProjectSnapshot("Shared", "other", "alice")).toBeNull();
    expect(loadProjectSnapshot("Shared", id, "alice")?.items.map(item => item.text)).toContain("pending");
    project.ydoc.destroy();
});
