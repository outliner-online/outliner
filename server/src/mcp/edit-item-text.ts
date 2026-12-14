import * as Y from "yjs";
import { applyCheckboxChanges, checkboxChanges } from "../../../shared/src/checkboxRollup.js";
import { nodeKindOf } from "../../../shared/src/services/outlineNodeKind.js";
import type { DocumentStore } from "../persistence.js";
import { Project } from "../schema/app-schema.js";
import type { LiveRoomHost } from "./live-room.js";
import { McpReadError } from "./mcp-error.js";
import { outlineItemRevision } from "./mutation-contract.js";
import { assertLiveOutline, OutlineIndex } from "./outliner-read-service.js";

type Edit = { oldText: string; newText: string; };
export type EditArgs = { projectId: string; itemId: string; operationId: string; edits: Edit[]; dryRun?: boolean; };

function refuse(reason: string): never {
    throw new McpReadError("validation_failed", "Cannot apply text edits", { reason });
}

function plan(source: string, edits: Edit[]) {
    const ranges = edits.map(({ oldText, newText }) => {
        if (!oldText && (source || edits.length !== 1)) refuse("empty_selector");
        const start = source.indexOf(oldText);
        if (start < 0) refuse("text_not_found");
        if (oldText && source.indexOf(oldText, start + 1) >= 0) refuse("ambiguous_text");
        return { start, oldText, newText };
    }).sort((a, b) => b.start - a.start);

    // Keep source order even when trimming puts adjacent splices at the same offset.
    let end = source.length;
    const parts: string[] = [];
    for (const { start, oldText, newText } of ranges) {
        if (start + oldText.length > end) refuse("overlapping_edits");
        parts.push(source.slice(start + oldText.length, end), newText);
        end = start;
    }
    const text = source.slice(0, end) + parts.reverse().join("");
    if (/[\r\n]/.test(text)) refuse("multiline_text");
    return { ranges, text };
}

function splice(target: Y.Text, { start, oldText, newText }: Edit & { start: number; }) {
    // Compare code points, then translate the retained edges to Y.Text's UTF-16 offsets.
    const a = [...oldText], b = [...newText];
    let left = 0, right = 0;
    while (left < a.length && a[left] === b[left]) left++;
    while (right < Math.min(a.length, b.length) - left && a[a.length - right - 1] === b[b.length - right - 1]) right++;
    const offset = start + a.slice(0, left).join("").length;
    const remove = a.slice(left, a.length - right).join("").length;
    const insert = b.slice(left, b.length - right).join("");
    if (remove) target.delete(offset, remove);
    if (insert) target.insert(offset, insert);
}

// YTree installs a deep observer. Reuse the live wrapper, never its ID index.
const projects = new WeakMap<Y.Doc, Project>();

export async function editItemText(
    host: LiveRoomHost,
    room: string,
    doc: Y.Doc,
    availableStore: () => DocumentStore | undefined,
    { projectId, itemId, edits, dryRun }: EditArgs,
) {
    const project = projects.get(doc) ?? Project.fromDoc(doc);
    projects.set(doc, project);
    const index = new OutlineIndex(project);
    const item = index.resolve(itemId);
    const parent = index.parent(item);
    const target = item.yMap.get("text");
    if (
        !parent || nodeKindOf(item) !== "text" || !(target instanceof Y.Text) || target.doc !== doc
        || target.length !== target.toString().length
    ) {
        throw new McpReadError("kind_mismatch", "Expected a body Text item", { reason: "expected_body_text" });
    }
    const source = target.toString();
    const { text, ranges } = plan(source, edits);
    const snapshot = () => ({ projectId, itemId, text: target.toString(), revision: outlineItemRevision(item) });
    if (dryRun) return { projectId, itemId, text, applied: false, dryRun: true, wouldChange: text !== source };
    if (text === source) return { ...snapshot(), applied: false, dryRun: false };
    const store = availableStore();
    if (!store) throw new McpReadError("unavailable", "Persistence unavailable");
    try {
        const result = doc.transact(() => {
            for (const range of ranges) splice(target, range);
            item.yMap.set("lastChanged", Date.now());
            applyCheckboxChanges(checkboxChanges(parent));
            return snapshot();
        });
        assertLiveOutline(host, room, doc);
        if (result.text !== text || target.toString() !== text || item.yMap.get("text") !== target) {
            throw new Error("Unconfirmed edit");
        }
        await store(room, doc);
        assertLiveOutline(host, room, doc);
        if (new OutlineIndex(project).resolve(itemId).yMap.get("text") !== target) throw new Error("Item replaced");
        return { ...result, applied: true, dryRun: false };
    } catch {
        return { projectId, itemId, applied: null, reason: "publication_unknown" };
    }
}
