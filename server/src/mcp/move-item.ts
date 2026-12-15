import { applyCheckboxChanges, checkboxChanges } from "../../../shared/src/checkboxRollup.js";
import { canAcceptChild, isLayoutNode, isTextNode } from "../../../shared/src/services/outlineNodeKind.js";
import type { Item, Project } from "../schema/app-schema.js";
import { McpReadError } from "./mcp-error.js";
import { OutlineIndex } from "./outliner-read-service.js";

export type Destination = {
    parentId: string;
    position: { kind: "first" | "last"; } | { kind: "before" | "after"; itemId: string; };
};

export type Move = { itemId: string; expectedParentId: string; destination: Destination; };

function invalid(reason: string): never {
    throw new McpReadError("validation_failed", "Invalid subtree move", { reason });
}

// Run on the isolated Yjs replica. Only its incremental update is published,
// so intermediate tree computations and failed placements never reach peers.
export function planMove(project: Project, index: OutlineIndex, { itemId, expectedParentId, destination }: Move) {
    const source = index.resolve(itemId);
    const old = index.parent(source);
    if (!old) invalid("page_source");
    if (old.id !== expectedParentId) {
        throw new McpReadError("stale_revision", "Source parent changed", { reason: "source_parent_changed" });
    }
    const { parentId, position } = destination;
    const parent = index.resolve(parentId);
    for (let node: Item | undefined = parent; node; node = index.parent(node)) {
        if (node === source) invalid("cycle");
    }
    const siblings = index.children.get(parent.key)!.filter(item => item !== source);
    let offset = position.kind === "first" ? 0 : siblings.length;
    if ("itemId" in position) {
        const anchor = index.resolve(position.itemId);
        if (anchor === source) invalid("self_anchor");
        if (index.parent(anchor) !== parent) {
            throw new McpReadError("stale_revision", "Anchor moved", { reason: "destination_changed" });
        }
        offset = siblings.indexOf(anchor) + Number(position.kind === "after");
    }
    if (!canAcceptChild(parent, source)) throw new McpReadError("kind_mismatch", "Invalid parent kind");
    const location = (at: Item, children: Item[], i: number) => {
        const { pageId } = index.serialize(at);
        if (!isTextNode(index.resolve(pageId))) invalid("invalid_page");
        const id = (item?: Item) => item ? index.resolve(item.id).id : null;
        return { parentId: at.id, pageId, previousItemId: id(children[i - 1]), nextItemId: id(children[i + 1]) };
    };
    const before = index.children.get(old.key)!;
    const start = before.indexOf(source);
    const from = location(old, before, start);
    const wouldChange = old !== parent || start !== offset;
    const rollup: { itemId: string; checked: boolean; }[] = [];
    if (wouldChange) {
        const tree = project.tree;
        if (old !== parent) {
            tree.moveChildToParent(source.key, parent.key);
            if (isLayoutNode(parent)) {
                const span = source.columnSpan;
                if (!span || !Number.isInteger(span) || span < 1 || span > 12) source.columnSpan = 12;
            } else if (isLayoutNode(old)) source.columnSpan = undefined;
        }
        if (siblings[offset]) tree.setNodeBefore(source.key, siblings[offset].key);
        else if (old === parent) tree.setNodeOrderToEnd(source.key);
        // Both paths can meet. Project the first path into the second so
        // a shared ancestor never receives a transient prefix or timestamp.
        const planned = new Map<string, string>();
        for (const branch of new Set([old, parent])) {
            for (const { item, text } of checkboxChanges(branch, undefined, planned)) planned.set(item.key, text);
        }
        for (const item of index.ordered) {
            const text = planned.get(item.key);
            if (text && text !== item.text) {
                rollup.push({ itemId: index.resolve(item.id).id, checked: text.startsWith("[x] ") });
                applyCheckboxChanges([{ item, text }]);
            }
        }
    }
    const after = new OutlineIndex(project).children.get(parent.key)!;
    if (after[offset]?.key !== source.key) invalid("unrepresentable_position");
    return {
        from,
        to: location(parent, after, offset),
        wouldChange,
        columnSpan: Number.isFinite(source.columnSpan) ? source.columnSpan : null,
        rollup,
    };
}
