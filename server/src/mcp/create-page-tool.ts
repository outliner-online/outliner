import type { Hocuspocus } from "@hocuspocus/server";
import * as Y from "yjs";
import { applyCheckboxChanges, checkboxChanges } from "../../../shared/src/checkboxRollup.js";
import { nodeKindOf } from "../../../shared/src/services/outlineNodeKind.js";
import type { DocumentStore } from "../persistence.js";
import { Project } from "../schema/app-schema.js";
import { type EditArgs, editItemText } from "./edit-item-text.js";
import { releaseWithoutStore } from "./live-room.js";
import { McpEffectError, McpReadError } from "./mcp-error.js";
import { type Destination, type Move, planMove } from "./move-item.js";
import { IdempotencyCache } from "./mutation-contract.js";
import { assertLiveOutline, OutlineIndex } from "./outliner-read-service.js";

type ItemInput = {
    text: string;
    destination: Destination;
};
type Args = { projectId: string; operationId: string; dryRun?: boolean; } & ({ title: string; } | ItemInput | Move);

function planItem(index: OutlineIndex, { destination, text }: ItemInput) {
    const { parentId, position } = destination;
    const parent = index.resolve(parentId);
    if (nodeKindOf(parent) !== "text") throw new McpReadError("kind_mismatch", "Expected a Text parent");
    const { pageId } = index.serialize(parent);
    const children = index.children.get(parent.key)!;
    let offset = position.kind === "first" ? 0 : children.length;
    if ("itemId" in position) {
        const anchor = index.resolve(position.itemId);
        if (index.parent(anchor) !== parent) {
            throw new McpReadError("stale_revision", "Anchor is no longer a direct child", {
                reason: "destination_changed",
            });
        }
        offset = children.indexOf(anchor) + Number(position.kind === "after");
    }
    const changes = checkboxChanges(parent, text);
    const rollup = changes.map(({ item, text }) => ({
        itemId: index.resolve(item.id).id,
        checked: text.startsWith("[x] "),
    }));
    return { parent, changes, placement: { parentId, pageId, index: offset, rollup } };
}

function candidates(title: string) {
    const names = [title.trim().toLowerCase()];
    try {
        names.push(decodeURIComponent(title).trim().toLowerCase());
    } catch {
        // Malformed escapes are literal page names.
    }
    return names;
}

function validate(title: string) {
    const trimmed = title.trim();
    if (!trimmed || /[\r\n/\uD800-\uDFFF]/u.test(title) || ["-", ".", ".."].includes(trimmed)) {
        throw new McpReadError("invalid_argument", "Invalid page title");
    }
    return trimmed;
}

export class CreatePageTool {
    private readonly replay: IdempotencyCache;

    constructor(
        private readonly host: Hocuspocus,
        private readonly canAccess: (uid: string, projectId: string) => Promise<boolean>,
        private readonly availableStore: () => DocumentStore | undefined,
        now = Date.now,
    ) {
        this.replay = new IdempotencyCache(now);
    }

    async authorize(uid: string, projectId: string) {
        if (await this.canAccess(uid, projectId).catch(() => false) !== true) {
            throw new McpReadError("forbidden", "Project is inaccessible");
        }
    }

    async create(uid: string, args: Args) {
        const { projectId, operationId, dryRun } = args;
        if (Buffer.byteLength(JSON.stringify(args)) > 32768) {
            throw new McpReadError("size_limit", "Outline arguments exceed 32 KiB");
        }
        if ("text" in args && /[\r\n\uD800-\uDFFF]/u.test(args.text)) {
            throw new McpReadError("invalid_argument", "Expected one well-formed line");
        }
        const fingerprint = "title" in args
            ? validate(args.title)
            : "itemId" in args
            ? JSON.stringify([args.itemId, args.expectedParentId, args.destination])
            : JSON.stringify([args.destination, args.text]);
        await this.authorize(uid, projectId);
        const attempt = () => this.attempt(uid, args);
        if (dryRun) return attempt();

        const key = JSON.stringify(["title" in args ? "create_page" : "itemId" in args ? "move_item" : "create_item",
            uid, projectId, operationId]);
        const { result, replayed } = await this.replay.runChecked(key, fingerprint, attempt);
        if (result.applied === null) {
            if ("itemId" in result) {
                throw new McpEffectError("internal_failure", "Item mutation could not be confirmed", {
                    ...result,
                    replayed,
                }, { applied: null, replayed, entity: `item:${result.itemId}` });
            }
            const { pageId } = result;
            throw new McpEffectError("internal_failure", "Page creation could not be confirmed", {
                applied: null,
                replayed,
                pageId,
            }, { applied: null, replayed, entity: `page:${pageId}` });
        }
        return { ...result, replayed };
    }

    async edit(uid: string, args: EditArgs) {
        const { projectId, itemId, operationId, edits } = args;
        if (edits.some(e => /[\uD800-\uDFFF]/u.test(e.oldText) || /[\uD800-\uDFFF]/u.test(e.newText))) {
            throw new McpReadError("invalid_argument", "Malformed UTF-16");
        }
        await this.authorize(uid, projectId);
        const key = JSON.stringify(["edit_item_text", uid, projectId, operationId]);
        const fingerprint = JSON.stringify([itemId, edits.map(e => [e.oldText, e.newText])]);
        const { result, replayed } = await this.replay.runChecked(args.dryRun ? undefined : key, fingerprint,
            () =>
                this.withRoom(uid, args, (room, doc) => editItemText(this.host, room, doc, this.availableStore, args)));
        if (result.applied === null) {
            throw new McpEffectError("internal_failure", "Edit could not be confirmed", { ...result, replayed }, {
                applied: null,
                replayed,
            });
        }
        return { ...result, replayed };
    }

    private async attempt(uid: string, args: Args) {
        return this.withRoom(uid, args, async (room, doc) => {
            // Capture and validate synchronously. Publishing just the delta gives
            // us a candidate ID even if an observer throws during application.
            const draft = new Y.Doc();
            Y.applyUpdate(draft, Y.encodeStateAsUpdate(doc));
            const project = Project.fromDoc(draft);
            const index = new OutlineIndex(project);
            const publish = async <T extends object, R extends object>(identity: T, captured: R) => {
                const store = this.availableStore();
                if (!store) throw new McpReadError("unavailable", "Persistence unavailable");
                const update = Y.encodeStateAsUpdate(draft, Y.encodeStateVector(doc));
                try {
                    Y.applyUpdate(doc, update);
                    await store(room, doc);
                    return { applied: true, dryRun: false, ...identity, ...captured };
                } catch {
                    return { applied: null, ...identity };
                }
            };
            if ("itemId" in args) {
                const placement = planMove(project, index, args);
                const identity = { projectId: args.projectId, itemId: args.itemId };
                if (args.dryRun || !placement.wouldChange) {
                    return { ...identity, ...placement, applied: false, dryRun: !!args.dryRun, replayed: false };
                }
                return publish({ ...identity, from: placement.from, to: placement.to }, placement);
            }
            if ("destination" in args) {
                const { parent, changes, placement } = planItem(index, args);
                if (args.dryRun) {
                    return { applied: false, dryRun: true, replayed: false, wouldChange: true, ...placement };
                }
                const item = draft.transact(() => {
                    const child = parent.items.addNode(uid, placement.index);
                    child.updateText(args.text);
                    applyCheckboxChanges(changes);
                    return child;
                });
                const created = new OutlineIndex(project);
                const node = created.serialize(created.resolve(item.id));
                return await publish({ itemId: item.id, parentId: placement.parentId, pageId: placement.pageId }, {
                    node,
                });
            }
            const title = validate(args.title);
            const names = new Set(candidates(title));
            for (const item of index.ordered) index.resolve(item.id);
            for (const page of index.children.get("root")!) {
                if (candidates(page.text).some(name => names.has(name))) {
                    throw new McpReadError("validation_failed", "Page title conflicts with an existing page", {
                        reason: "page_title_conflict",
                    });
                }
            }
            if (args.dryRun) return { applied: false, dryRun: true, replayed: false, wouldChange: true, title };

            const pageId = project.addPage(title, uid).id;
            const created = new OutlineIndex(project);
            const page = created.serialize(created.resolve(pageId));
            return await publish({ pageId }, { title, page });
        });
    }

    private async withRoom<T>(
        uid: string,
        args: { projectId: string; },
        run: (room: string, doc: Y.Doc) => Promise<T>,
    ) {
        const room = `projects/${args.projectId}`;
        const connection = await this.host.openDirectConnection(room, { context: { uid } });
        const document = connection.document;
        if (!document) throw new McpReadError("not_found", "Project not found");
        const doc = document as unknown as Y.Doc;
        try {
            await this.authorize(uid, args.projectId);
            assertLiveOutline(this.host, room, doc);
            return await run(room, doc);
        } finally {
            // disconnect() would store even a preview or a missing project.
            try {
                releaseWithoutStore(connection);
                await this.host.unloadDocument(document);
            } catch {
                // Cleanup cannot invalidate an acknowledged or uncertain publication.
            }
        }
    }
}
