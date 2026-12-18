import { Item } from "./app-schema.js";

/** Plan bottom up. The prospective child replaces the previous level on
 * subsequent steps, so preview and application see identical child states. */
export function checkboxChanges(parent: Item, prospective?: string, planned?: ReadonlyMap<string, string>) {
    const changes: { item: Item; text: string; }[] = [];
    let replaced: string | undefined;
    while (parent.text.startsWith("[ ] ") || parent.text.startsWith("[x] ")) {
        let checked = prospective?.startsWith("[x] ") ?? false;
        let unchecked = prospective?.startsWith("[ ] ") ?? false;
        const children = parent.items;
        for (const child of children.iterateUnordered?.() ?? children) {
            if (replaced !== undefined && child.key === replaced) continue;
            const text = planned?.get(child.key) ?? child.text;
            checked ||= text.startsWith("[x] ");
            unchecked ||= text.startsWith("[ ] ");
            if (unchecked) break;
        }
        if (!checked && !unchecked) break;
        prospective = (unchecked ? "[ ] " : "[x] ") + parent.text.slice(4);
        if (prospective !== (planned?.get(parent.key) ?? parent.text)) {
            changes.push({ item: parent, text: prospective });
        }
        const up = parent.parent;
        if (!up || up.parentKey === "root") break;
        replaced = parent.key;
        parent = new Item(up.ydoc, up.tree, up.parentKey);
    }
    return changes;
}

export function applyCheckboxChanges(changes: ReturnType<typeof checkboxChanges>) {
    for (const { item, text } of changes) item.updateText(text);
}
