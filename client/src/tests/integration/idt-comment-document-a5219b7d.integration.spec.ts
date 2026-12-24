import { fireEvent, render, waitFor, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { expect, it } from "vitest";
import * as Y from "yjs";
import OutlinerBase from "../../components/OutlinerBase.svelte";
import { Project } from "../../schema/app-schema";
import { store } from "../../stores/store.svelte";

it("remounts the comment owner when a replacement document has the same GUID and item IDs", async () => {
    const first = new Y.Doc({ guid: "comment-room" });
    const second = new Y.Doc({ guid: first.guid });
    const project = Project.fromDoc(first);
    const page = project.addPage("Page", "viewer");
    const row = page.items.addNode("viewer");
    row.updateText("Item");
    row.addComment("viewer", "Shared comment");
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    const replacement = Project.fromDoc(second);
    const nextPage = replacement.items.at(0)!;
    const nextRow = nextPage.items.at(0)!;
    expect(nextPage.id).toBe(page.id);
    expect(nextRow.id).toBe(row.id);
    expect(nextRow.ydoc).not.toBe(first);

    const previous = { project: store.project, page: store.currentPage, selected: store.openCommentItemId };
    store.project = project;
    store.currentPage = page;
    store.openCommentItemId = null;
    const props = { projectName: "Project", pageName: "Page" };
    const view = render(OutlinerBase, { ...props, pageItem: page });
    try {
        const original = store.activeViewModel;
        expect(original?.getViewModel(row.id)?.original.ydoc).toBe(first);
        await view.rerender({ ...props, pageItem: project.items.at(0)! });
        expect(store.activeViewModel).toBe(original);

        store.project = replacement;
        store.currentPage = nextPage;
        await view.rerender({ ...props, pageItem: nextPage });
        expect(store.activeViewModel?.getViewModel(row.id)?.original.ydoc).toBe(second);
        await fireEvent.click(view.getByTestId("comment-button-" + row.id));
        const thread = within(await view.findByTestId("comment-thread"));
        expect(thread.getByText("Shared comment")).toBeTruthy();

        row.addComment("viewer", "Detached update");
        nextRow.addComment("viewer", "Current update");
        await tick();
        await waitFor(() => expect(thread.getByText("Current update")).toBeTruthy());
        expect(thread.queryByText("Detached update")).toBeNull();
    } finally {
        view.unmount();
        store.project = previous.project;
        store.currentPage = previous.page;
        store.openCommentItemId = previous.selected;
        first.destroy();
        second.destroy();
    }
});
