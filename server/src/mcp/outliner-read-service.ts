import * as Y from "yjs";
import { nodeKindOf, type OutlineNodeKind } from "../../../shared/src/services/outlineNodeKind.js";
import { readSqlCatalog } from "../../../shared/src/services/sqlCatalog.js";
import { unavailableViewSources } from "../../../shared/src/services/viewSourceDiagnostics.js";
import { type ProjectDescriptor, ProjectDirectoryError } from "../project-directory.js";
import { Item, Project } from "../schema/app-schema.js";
import { readGridPresentation } from "./grid-presentation.js";
import { gridColumnsWithVisibility, mcpGridComponents } from "./grid-visibility.js";
import { isLiveRoom, type LiveRoomHost, releaseWithoutStore } from "./live-room.js";
import { type McpErrorCode, McpReadError } from "./mcp-error.js";
import { outlineItemRevision, revisionOf } from "./mutation-contract.js";

export type { McpErrorCode };
export { McpReadError };

export interface OutlineNodeRead {
    id: string;
    kind: OutlineNodeKind;
    pageId: string;
    isPage: boolean;
    parentId?: string;
    childCount: number;
    text?: string;
    gridId?: string;
    calendarId?: string;
    diagramId?: string;
    kanbanId?: string;
    placementId?: string;
    children?: OutlineNodeRead[];
    /**
     * Content-hash revision of this node's own outline_items fields (text,
     * done, tags, due/start/rrule, ...), computed with the exact same
     * formula writeRelation's outline_items precondition check uses. A
     * client can pass this straight back as write_relation's
     * expectedRevision to guard a read-modify-write cycle.
     */
    revision: string;
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
type ResolvableEntityKind = "grids" | "calendars" | "tables" | "schedules" | "kanbans";

function assertId(value: string, label: string): void {
    if (!ID.test(value)) throw new McpReadError("invalid_argument", `Invalid ${label}`);
}

function parseResolvablePath(pathname: string): {
    projectTitle: string;
    pageTitle?: string;
    entityKind?: ResolvableEntityKind;
    entityId?: string;
    entityListKind?: "schedules" | "kanbans";
} {
    const encodedParts = pathname.split("/");
    if (encodedParts[encodedParts.length - 1] === "") encodedParts.pop();
    if (encodedParts[0] !== "" || encodedParts.slice(1).some(part => part === "")) {
        throw new McpReadError("invalid_argument", "Unsupported Outliner URL path", {
            stage: "path_validation",
            partsLength: encodedParts.length - 1,
        });
    }

    let parts: string[];
    try {
        parts = encodedParts.slice(1).map(decodeURIComponent);
    } catch {
        throw new McpReadError("invalid_argument", "Malformed Outliner URL encoding", {
            stage: "url_decoding",
            pathnameLength: pathname.length,
        });
    }

    if (parts.length === 1) return { projectTitle: parts[0]! };
    if (parts.length === 2 && parts[1] !== "-") return { projectTitle: parts[0]!, pageTitle: parts[1]! };
    if (parts.length === 3 && parts[1] === "-" && ["schedules", "kanbans"].includes(parts[2]!)) {
        return { projectTitle: parts[0]!, entityListKind: parts[2] as "schedules" | "kanbans" };
    }

    // Keep accepting the pre-#5012 resource-first form for existing MCP
    // clients. The client itself only generates the canonical project-first
    // form below.
    if (parts.length === 3 && ["grids", "calendars", "tables", "schedules"].includes(parts[0]!)) {
        return {
            entityKind: parts[0] as ResolvableEntityKind,
            projectTitle: parts[1]!,
            entityId: parts[2]!,
        };
    }

    if (
        parts.length === 4 && parts[1] === "-"
        && ["grids", "calendars", "tables", "schedules", "kanbans"].includes(parts[2]!)
    ) {
        return {
            projectTitle: parts[0]!,
            entityKind: parts[2] as ResolvableEntityKind,
            entityId: parts[3]!,
        };
    }

    throw new McpReadError("invalid_argument", "Unsupported Outliner URL path", {
        stage: "path_validation",
        partsLength: parts.length,
        hasEntityKind: parts.includes("-"),
    });
}

/** Check before Project.fromDoc, which can initialize a missing tree. */
export function assertLiveOutline(host: LiveRoomHost, room: string, doc: Y.Doc) {
    if (!doc) throw new McpReadError("not_found", "Project not found");
    if (doc.isDestroyed || !isLiveRoom(host, room, doc)) throw new McpReadError("unavailable", "Room replaced");
    const map = doc.share.has("orderedTree") && doc.getMap<Y.Map<unknown>>("orderedTree");
    if (!map || !map.size) throw new McpReadError("not_found", "Project not found");
    if (
        !(map.get("root")?.get("_parentHistory") instanceof Y.Map) || doc.store.pendingStructs
        || doc.store.pendingDs
    ) {
        throw new McpReadError("unavailable", "Incomplete outline");
    }
}

/** One synchronous tree capture. Never retain this index across an await. */
export class OutlineIndex {
    readonly children = new Map<string, Item[]>();
    readonly ordered: Item[] = [];
    private readonly ids = new Map<string, Item | undefined>();
    private readonly parents = new Map<Item, Item>();
    private readonly pages = new Map<Item, Item>();

    constructor(project: Project) {
        const { tree, ydoc } = project;
        const stack: Item[] = [];
        const expand = (parent?: Item) => {
            const key = parent?.key ?? "root";
            // Items catches tree errors for rendering. Discovery must fail closed.
            if (this.children.has(key)) throw new Error("Repeated outline node");
            const keys = tree.sortChildrenByOrder(tree.getNodeChildrenFromKey(key), key);
            const items = keys.map(child => new Item(ydoc, tree, child));
            this.children.set(key, items);
            for (let i = items.length - 1; i >= 0; i--) {
                const item = items[i];
                if (parent) this.parents.set(item, parent);
                this.pages.set(item, parent ? this.pages.get(parent)! : item);
                stack.push(item);
            }
        };
        expand();
        while (stack.length) {
            const item = stack.pop()!;
            this.ordered.push(item);
            this.ids.set(item.id, this.ids.has(item.id) ? undefined : item);
            expand(item);
        }
        if (this.children.size !== ydoc.getMap("orderedTree").size) throw new Error("Incomplete outline");
    }

    resolve(id: string): Item {
        if (typeof id !== "string" || !ID.test(id)) {
            throw new McpReadError("validation_failed", "Invalid item ID", { reason: "invalid_item_id" });
        }
        if (!this.ids.has(id)) throw new McpReadError("not_found", "Item not found");
        const item = this.ids.get(id);
        if (!item) throw new McpReadError("validation_failed", "Ambiguous item ID", { reason: "ambiguous_item_id" });
        return item;
    }

    parent(item: Item) {
        return this.parents.get(item);
    }

    serialize(item: Item): OutlineNodeRead {
        const parent = this.parent(item);
        const kind = nodeKindOf(item);
        const value: OutlineNodeRead = {
            id: this.resolve(item.id).id,
            pageId: this.resolve(this.pages.get(item)!.id).id,
            isPage: !parent,
            kind,
            childCount: this.children.get(item.key)!.length,
            revision: outlineItemRevision(item),
        };
        if (parent) value.parentId = this.resolve(parent.id).id;
        if (kind === "text") value.text = item.text;
        if (kind === "grid") value.gridId = item.yjsGridId;
        if (kind === "calendar") value.calendarId = item.calendarId;
        if (kind === "diagram") value.diagramId = item.diagramId;
        if (kind === "kanban") {
            value.kanbanId = item.kanbanId;
            value.placementId = item.key;
        }
        return value;
    }

    list(projectId: string, parentId: string | undefined, limit: number, cursor?: string) {
        const encode = (id: string) => Buffer.from(JSON.stringify([1, projectId, parentId, id])).toString("base64url");
        const staleCursor = () => new McpReadError("stale_revision", "Restart enumeration", { reason: "stale_cursor" });
        let anchorId: string | undefined;
        if (cursor !== undefined) {
            try {
                const id = JSON.parse(Buffer.from(cursor, "base64url").toString())[3];
                if (typeof id !== "string" || !ID.test(id) || encode(id) !== cursor) throw new Error();
                anchorId = id;
            } catch {
                throw new McpReadError("invalid_argument", "Invalid outline cursor");
            }
        }
        let parentKey = "root";
        if (parentId !== undefined) {
            try {
                parentKey = this.resolve(parentId).key;
            } catch (error) {
                if (anchorId !== undefined && error instanceof McpReadError && error.code === "not_found") {
                    throw staleCursor();
                }
                throw error;
            }
        }
        const siblings = this.children.get(parentKey)!;
        let start = 0;
        if (anchorId !== undefined) {
            const anchor = this.ids.get(anchorId);
            start = anchor ? siblings.indexOf(anchor) + 1 : 0;
            if (!start) throw staleCursor();
        }
        const items = siblings.slice(start, start + limit).map(item => this.serialize(item));
        const hasMore = start + items.length < siblings.length;
        return {
            items,
            returnedCount: items.length,
            totalCount: siblings.length,
            hasMore,
            ...(hasMore && { nextCursor: encode(items[items.length - 1].id) }),
        };
    }
}

export class OutlinerReadService {
    constructor(
        private readonly hocuspocus: LiveRoomHost,
        private readonly canAccess: (uid: string, projectId: string) => Promise<boolean>,
        private readonly accessibleProjects: (uid: string) => Promise<ProjectDescriptor[]>,
    ) {}

    /**
     * Resource-side project authorization using the authenticated UID's
     * membership. Missing, denied, or erroring evidence is forbidden.
     */
    private async authorize(uid: string, projectId: string): Promise<void> {
        let allowed = false;
        try {
            allowed = await this.canAccess(uid, projectId);
        } catch {
            allowed = false;
        }
        if (allowed !== true) throw new McpReadError("forbidden", "Project is inaccessible");
    }

    private async withProject<T>(
        uid: string,
        projectId: string,
        read: (project: Project) => T | Promise<T>,
        outline = false,
    ): Promise<T> {
        assertId(projectId, "project ID");
        await this.authorize(uid, projectId);
        const room = `projects/${projectId}`;
        const connection = await this.hocuspocus.openDirectConnection(room, { context: { uid } });
        let result: T | undefined;
        let readError: unknown;
        let readFailed = false;
        let cleanupError: unknown;
        let cleanupFailed = false;
        try {
            // Recheck after the asynchronous room opening: a grant revoked
            // while the open was pending must not reach the read.
            await this.authorize(uid, projectId);
            try {
                const doc = connection.document as unknown as Y.Doc;
                if (outline) assertLiveOutline(this.hocuspocus, room, doc);
                result = await read(Project.fromDoc(doc));
            } catch (error) {
                readFailed = true;
                readError = error;
            }
        } finally {
            try {
                if (outline && connection.document && !isLiveRoom(this.hocuspocus, room, connection.document)) {
                    releaseWithoutStore(connection);
                } else await connection.disconnect();
            } catch (error) {
                cleanupFailed = true;
                cleanupError = error;
            }
        }
        // Recheck after the read and connection release before disclosing
        // either a captured result or a source-specific error. Keeping a
        // thrown read outcome until here prevents cleanup-time revocation
        // from leaking entity existence through not_found diagnostics.
        await this.authorize(uid, projectId);
        if (cleanupFailed) throw cleanupError;
        if (readFailed) throw readError;
        return result as T;
    }

    async resolveUrl(
        uid: string,
        rawUrl: string,
    ): Promise<
        {
            projectId: string;
            pageId?: string;
            entityId?: string;
            kind:
                | "project"
                | "page"
                | "grid"
                | "calendar"
                | "table"
                | "schedule"
                | "schedule-list"
                | "kanban"
                | "kanban-list";
        }
    > {
        let url: URL;
        try {
            url = new URL(rawUrl);
        } catch {
            throw new McpReadError("invalid_argument", "Malformed Outliner URL", {
                stage: "url_parsing",
                inputLength: rawUrl.length,
            });
        }
        if (
            url.protocol !== "https:"
            && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
        ) {
            throw new McpReadError("invalid_argument", "Unsupported Outliner URL", {
                stage: "url_validation",
                protocol: url.protocol,
                hostname: url.hostname,
            });
        }
        const { projectTitle, pageTitle, entityKind, entityId, entityListKind } = parseResolvablePath(url.pathname);
        if (entityId !== undefined) assertId(entityId, "entity ID");
        const resolutionDebug = {
            inputUrl: `${url.origin}${url.pathname}`,
            pathname: url.pathname,
            projectSegment: projectTitle,
            interpretedAs: "projectTitle",
            lookupCondition: "projectUsers.accessibleUserIds array-contains authenticated uid; exact title match",
        };
        let candidates: ProjectDescriptor[];
        try {
            candidates = await this.accessibleProjects(uid);
        } catch (error) {
            if (error instanceof ProjectDirectoryError) {
                throw new McpReadError("not_found", error.message, {
                    ...resolutionDebug,
                    stage: "project_directory_read",
                    internalOperation: error.debug?.internalOperation ?? "accessibleProjects",
                    directoryErrorCode: error.code,
                    ...error.debug,
                });
            }
            throw error;
        }

        let foundProjectWithoutEntity = false;
        let authorizedCandidateCount = 0;

        for (const candidate of candidates) {
            const { projectId } = candidate;
            if (!ID.test(projectId) || !await this.canAccess(uid, projectId)) continue;
            authorizedCandidateCount++;
            if (candidate.title !== projectTitle) continue;
            foundProjectWithoutEntity = true;
            const resolved = await this.withProject(uid, projectId, project => {
                if (entityListKind === "schedules") return { projectId, kind: "schedule-list" as const };
                if (entityListKind === "kanbans") return { projectId, kind: "kanban-list" as const };
                if (entityKind) {
                    const exists = entityKind === "grids"
                        ? project.ydoc.getMap("yjsGrids").has(entityId!)
                        : entityKind === "calendars"
                        ? project.calendars.has(entityId!)
                        : entityKind === "tables"
                        ? project.ydoc.getMap("yjsTables").has(entityId!)
                        : entityKind === "schedules"
                        ? project.schedules.has(entityId!)
                        : project.ydoc.getMap("yjsKanbans").has(entityId!);
                    if (!exists) {
                        throw new McpReadError("not_found", `${entityKind.slice(0, -1)} not found`, {
                            ...resolutionDebug,
                            stage: "entity_lookup",
                            requestedProjectTitle: projectTitle,
                            entityKind,
                            entityId,
                        });
                    }
                    return {
                        projectId,
                        entityId,
                        kind: entityKind.slice(0, -1) as "grid" | "calendar" | "table" | "schedule" | "kanban",
                    };
                }
                if (!pageTitle) return { projectId, kind: "project" as const };
                const index = new OutlineIndex(project);
                const page = index.children.get("root")!.find(item => item.text === pageTitle);
                if (!page) {
                    throw new McpReadError("not_found", "Page not found", {
                        ...resolutionDebug,
                        stage: "page_lookup",
                        requestedProjectTitle: projectTitle,
                        requestedPageTitle: pageTitle,
                    });
                }
                return { projectId, pageId: index.resolve(page.id).id, kind: "page" as const };
            }, !!pageTitle);
            if (resolved) return resolved;
        }

        throw new McpReadError("not_found", "Accessible project not found", {
            ...resolutionDebug,
            stage: candidates.length === 0
                ? "project_discovery"
                : authorizedCandidateCount === 0
                ? "authorization_recheck"
                : "project_title_matching",
            requestedProjectTitle: projectTitle,
            requestedPageTitle: pageTitle,
            accessibleProjectCount: candidates.length,
            authorizedCandidateCount,
            foundProjectWithoutEntity,
        });
    }

    private withOutline<T>(uid: string, projectId: string, read: (index: OutlineIndex) => T) {
        return this.withProject(uid, projectId, project => read(new OutlineIndex(project)), true);
    }

    listOutline(uid: string, projectId: string, parentId?: string, limit = 100, cursor?: string) {
        return this.withOutline(uid, projectId, index => index.list(projectId, parentId, limit, cursor));
    }

    getItem(uid: string, projectId: string, itemId: string): Promise<OutlineNodeRead> {
        assertId(itemId, "item ID");
        return this.withOutline(uid, projectId, index => index.serialize(index.resolve(itemId)));
    }

    getSubtree(
        uid: string,
        projectId: string,
        itemId: string,
        depth = 3,
        limit = 100,
    ): Promise<{ root: OutlineNodeRead; truncated: boolean; }> {
        if (
            !Number.isInteger(depth) || depth < 0 || depth > 10 || !Number.isInteger(limit) || limit < 1 || limit > 500
        ) {
            throw new McpReadError("invalid_argument", "depth must be 0..10 and limit must be 1..500");
        }
        assertId(itemId, "item ID");
        return this.withOutline(uid, projectId, index => {
            let count = 0;
            let truncated = false;
            const visit = (item: Item, remaining: number): OutlineNodeRead => {
                count++;
                const output = index.serialize(item);
                if (remaining === 0 && output.childCount > 0) truncated = true;
                else if (remaining > 0) {
                    output.children = [];
                    for (const child of index.children.get(item.key)!) {
                        if (count >= limit) {
                            truncated = true;
                            break;
                        }
                        output.children.push(visit(child, remaining - 1));
                    }
                }
                return output;
            };
            return { root: visit(index.resolve(itemId), depth), truncated };
        });
    }

    getAncestors(uid: string, projectId: string, itemId: string): Promise<OutlineNodeRead[]> {
        assertId(itemId, "item ID");
        return this.withOutline(uid, projectId, index => {
            const chain: OutlineNodeRead[] = [];
            for (let item: Item | undefined = index.resolve(itemId); item; item = index.parent(item)) {
                chain.push(index.serialize(item));
            }
            return chain.reverse();
        });
    }

    searchItems(uid: string, projectId: string, query: string, limit = 20) {
        if (!query.trim() || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new McpReadError(
                "invalid_argument",
                "query is required (max 200 characters) and limit must be 1..100",
            );
        }
        return this.withOutline(uid, projectId, index => {
            const matches = index.ordered
                .filter(item =>
                    nodeKindOf(item) === "text" && item.text.toLocaleLowerCase().includes(query.toLocaleLowerCase())
                );
            const items = matches.slice(0, limit).map(item => index.serialize(item));
            return {
                items,
                returnedCount: items.length,
                totalCount: matches.length,
                hasMore: items.length < matches.length,
            };
        });
    }

    getGrid(uid: string, projectId: string, gridId: string): Promise<Record<string, unknown>> {
        assertId(gridId, "Grid ID");
        return this.withProject(uid, projectId, project => {
            const grid = project.ydoc.getMap<Y.Map<unknown>>("yjsGrids").get(gridId);
            if (!grid) throw new McpReadError("not_found", "Grid not found");
            const query = String(grid.get("query") ?? "");
            const columnOrder = yValueToPlain(grid.get("columnOrder")) ?? [];
            const orderedColumnNames = Array.isArray(columnOrder)
                ? columnOrder.filter((value): value is string => typeof value === "string")
                : [];
            const components = grid.get("components");
            // Saved presentation configuration from the production domain
            // reader (issue #5436): a detached snapshot plus its content
            // revision. This is configuration evidence only — dormant settings
            // for result names absent from the current query are kept, and
            // nothing here claims a column currently renders.
            const { presentation, presentationRevision } = readGridPresentation(projectId, gridId, grid);
            return {
                id: gridId,
                name: String(grid.get("name") ?? ""),
                insertTargetTableId: grid.get("insertTargetTableId"),
                sourceDiagnostics: unavailableViewSources(),
                query,
                columnOrder,
                columns: gridColumnsWithVisibility(components, orderedColumnNames),
                components: mcpGridComponents(components),
                revision: revisionOf({
                    query,
                    catalogRevision: (() => {
                        const catalog = readSqlCatalog(projectId, project.ydoc as never);
                        return catalog.status === "ready" ? catalog.snapshot.revision : undefined;
                    })(),
                }),
                presentation,
                presentationRevision,
            };
        });
    }

    getCalendar(uid: string, projectId: string, calendarId: string): Promise<Record<string, unknown>> {
        assertId(calendarId, "Calendar ID");
        return this.withProject(uid, projectId, project => {
            const calendar = project.calendars.get(calendarId);
            if (!calendar) throw new McpReadError("not_found", "Calendar not found");
            const settings = yValueToPlain(calendar) as Record<string, unknown>;
            const query = String(settings.query ?? "");
            return {
                id: calendarId,
                ...settings,
                name: String(settings.name ?? ""),
                query,
                viewType: String(settings.viewType ?? "week"),
                groupAxes: settings.groupAxes ?? [],
                laneOrder: settings.laneOrder ?? [],
                // Matches OutlinerRelationService.setViewQuery's own
                // revisionOf(query) formula exactly, so this can be passed
                // straight back as set_view_query's expectedRevision.
                revision: revisionOf(query),
            };
        });
    }

    listNotificationTargets(uid: string, projectId: string): Promise<
        { objectId: string; kind: "grid" | "calendar" | "kanban"; name: string; contextShape: string; }[]
    > {
        return this.withProject(uid, projectId, project => {
            const collect = (mapName: string, kind: "grid" | "kanban", contextShape: string) =>
                [...project.ydoc.getMap<Y.Map<unknown>>(mapName).entries()].map(([objectId, value]) => ({
                    objectId,
                    kind,
                    name: String(value.get("name") ?? ""),
                    contextShape,
                }));
            return [...collect("yjsGrids", "grid", "v1/table"),
                ...[...project.calendars.entries()].map(([objectId, value]) => ({
                    objectId,
                    kind: "calendar" as const,
                    name: String(value.get("name") ?? ""),
                    contextShape: "v1/calendar-range",
                })), ...collect("yjsKanbans", "kanban", "v1/board")]
                .sort((a, b) => a.kind.localeCompare(b.kind) || a.objectId.localeCompare(b.objectId));
        });
    }
}

function yValueToPlain(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(yValueToPlain);
    if (value && typeof value === "object" && "entries" in value && typeof value.entries === "function") {
        return Object.fromEntries(
            Array.from(value.entries() as Iterable<[string, unknown]>, ([key, child]) => [key, yValueToPlain(child)]),
        );
    }
    if (value && typeof value === "object" && "toArray" in value && typeof value.toArray === "function") {
        return (value.toArray() as unknown[]).map(yValueToPlain);
    }
    return value;
}
