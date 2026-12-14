import type { Hocuspocus } from "@hocuspocus/server";
import * as Y from "yjs";
import type { DocumentStore } from "../persistence.js";
import { Project } from "../schema/app-schema.js";
import { releaseWithoutStore } from "./live-room.js";
import { McpEffectError, McpReadError } from "./mcp-error.js";
import { IdempotencyCache } from "./mutation-contract.js";
import { assertLiveOutline, OutlineIndex } from "./outliner-read-service.js";

type Args = { projectId: string; title: string; operationId: string; dryRun?: boolean; };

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
            throw new McpReadError("size_limit", "Page arguments exceed 32 KiB");
        }
        const title = validate(args.title);
        await this.authorize(uid, projectId);
        const attempt = () => this.attempt(uid, args);
        if (dryRun) return attempt();

        const key = JSON.stringify(["create_page", uid, projectId, operationId]);
        const { result, replayed } = await this.replay.runChecked(key, title, attempt);
        if (result.applied === null) {
            const { pageId } = result;
            throw new McpEffectError("internal_failure", "Page creation could not be confirmed", {
                applied: null,
                replayed,
                pageId,
            }, { applied: null, replayed, entity: `page:${pageId}` });
        }
        return { ...result, replayed };
    }

    private async attempt(uid: string, args: Args) {
        const room = `projects/${args.projectId}`;
        const connection = await this.host.openDirectConnection(room, { context: { uid } });
        const document = connection.document;
        if (!document) throw new McpReadError("not_found", "Project not found");
        const doc = document as unknown as Y.Doc;
        try {
            await this.authorize(uid, args.projectId);
            assertLiveOutline(this.host, room, doc);
            const title = validate(args.title);
            const names = new Set(candidates(title));
            // Capture and validate synchronously. Publishing just the delta gives
            // us a candidate ID even if an observer throws during application.
            const draft = new Y.Doc();
            Y.applyUpdate(draft, Y.encodeStateAsUpdate(doc));
            const project = Project.fromDoc(draft);
            const index = new OutlineIndex(project);
            for (const item of index.ordered) index.resolve(item.id);
            for (const page of index.children.get("root")!) {
                if (candidates(page.text).some(name => names.has(name))) {
                    throw new McpReadError("validation_failed", "Page title conflicts with an existing page", {
                        reason: "page_title_conflict",
                    });
                }
            }
            if (args.dryRun) return { applied: false, dryRun: true, replayed: false, wouldChange: true, title };
            const store = this.availableStore();
            if (!store) throw new McpReadError("unavailable", "Persistence unavailable");

            const pageId = project.addPage(title, uid).id;
            const created = new OutlineIndex(project);
            const page = created.serialize(created.resolve(pageId));
            const update = Y.encodeStateAsUpdate(draft, Y.encodeStateVector(doc));
            try {
                Y.applyUpdate(doc, update);
                await store(room, doc);
                // Acknowledgement establishes this creation's effect. A later
                // room replacement cannot make it unknown; page is the creation
                // snapshot, not a claim about the room's subsequent state.
                return { applied: true, dryRun: false, pageId, title, page };
            } catch {
                return { applied: null, pageId };
            }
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
