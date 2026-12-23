import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, it } from "vitest";
import { Items, Project } from "../schema/app-schema";
import { searchHighlightStore } from "../stores/searchHighlightStore.svelte";
import SearchPanel from "./SearchPanel.svelte";

afterEach(cleanup);

function setup() {
    const project = Project.createInstance("Test");
    const pageItem = project.addPage("Search and Commands", "user");
    const first = (pageItem.items as Items).addNode("user");
    first.updateText("command first");
    const second = (pageItem.items as Items).addNode("user");
    second.updateText("command second");
    render(SearchPanel, { project, pageItem, isVisible: true });
    return { first, second, pageItem };
}

it("preserves project matches, options and active item across disclosures", async () => {
    const { first, second } = setup();
    const query = screen.getByTestId("search-input");
    expect(document.activeElement).toBe(query);
    await fireEvent.change(screen.getByLabelText("Scope:"), { target: { value: "project" } });
    await fireEvent.click(screen.getByLabelText("Case Sensitive"));
    await fireEvent.input(query, { target: { value: "command" } });
    await fireEvent.click(screen.getByTestId("search-button"));
    await fireEvent.click(screen.getByText("command first"));
    expect(searchHighlightStore.activeItemId).toBe(first.id);
    await fireEvent.click(screen.getByText("Next"));
    for (const name of ["Toggle Replace", "Search options", "Toggle Replace", "Search options"]) {
        await fireEvent.click(screen.getByLabelText(name));
        expect(searchHighlightStore.activeItemId).toBe(second.id);
        expect(screen.getByTestId("search-results-hits").textContent).toBe("Hits: 2");
    }
    expect((screen.getByLabelText("Scope:") as HTMLSelectElement).value).toBe("project");
    expect((screen.getByLabelText("Case Sensitive") as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(screen.getByText("Previous"));
    expect(searchHighlightStore.activeItemId).toBe(first.id);
    await fireEvent.click(screen.getByLabelText("Toggle Replace"));
    expect(screen.queryByTestId("replace-input")).toBeNull();
    await fireEvent.click(screen.getByLabelText("Toggle Replace"));
    expect(screen.getByTestId("replace-input")).toBeDefined();
});

it("requires confirmation for an opted-in title and preserves both items on cancellation", async () => {
    const { pageItem, first, second } = setup();
    second.updateText("other text");
    await fireEvent.input(screen.getByTestId("search-input"), { target: { value: "command" } });
    await fireEvent.input(screen.getByTestId("replace-input"), { target: { value: "shortcut" } });
    const replace = screen.getByTestId("replace-button");
    await fireEvent.click(replace);
    expect(first.text.toString()).toBe("shortcut first");
    expect(pageItem.text.toString()).toBe("Search and Commands");
    await fireEvent.click(screen.getByLabelText("Include page titles"));
    await fireEvent.click(replace);
    expect(screen.getByText("Rename pages?")).toBeDefined();
    await fireEvent.click(screen.getByText("Cancel"));
    expect(pageItem.text.toString()).toBe("Search and Commands");
    expect(first.text.toString()).toBe("shortcut first");
    await fireEvent.click(replace);
    await fireEvent.click(screen.getByText("Rename and Replace"));
    expect(pageItem.text.toString()).toBe("Search and shortcuts");
});

it("leaves modified keys unhandled and closes on Escape", async () => {
    let closed = false;
    const project = Project.createInstance("Test");
    const pageItem = project.addPage("Test", "user");
    render(SearchPanel, {
        project,
        pageItem,
        isVisible: true,
        onclose: () => {
            closed = true;
        },
    });
    const query = screen.getByTestId("search-input");
    await fireEvent.click(screen.getByLabelText("Toggle Replace"));
    for (const keys of [
        { ctrlKey: true, key: "f" },
        { metaKey: true, key: "f" },
        { ctrlKey: true, key: "h" },
        { metaKey: true, altKey: true, key: "f" },
    ]) {
        expect(await fireEvent.keyDown(query, { ...keys, cancelable: true })).toBe(true);
        expect(screen.queryByTestId("replace-input")).toBeNull();
    }
    expect(closed).toBe(false);
    await fireEvent.keyDown(query, { key: "Escape" });
    expect(closed).toBe(true);
});
