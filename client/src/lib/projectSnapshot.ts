import { boundRoomScope, roomScope } from "../auth/accountScope";
import { getLogger } from "./logger";
import { projectRoomPath } from "./yjs/roomPath";
const logger = getLogger("projectSnapshot");
import { Project } from "../schema/app-schema";

export type SnapshotItem = {
    text: string;
    children: SnapshotItem[];
};

export type ProjectSnapshot = {
    title: string;
    items: SnapshotItem[];
};

const STORAGE_PREFIX = "outliner:project-snapshot:";

function hasWindowStorage(): boolean {
    return typeof window !== "undefined" && ("sessionStorage" in window || "localStorage" in window);
}

function toPlainText(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (typeof (value as { toString?: () => string; }).toString === "function") {
        return (value as { toString: () => string; }).toString();
    }
    return String(value ?? "");
}

interface ArrayLikeWithAt {
    length: number;
    at?: (index: number) => unknown;
    [index: number]: unknown;
}

interface ItemNode {
    text?: unknown;
    items?: unknown;
}

function collectItems(items: unknown): SnapshotItem[] {
    const arr = items as ArrayLikeWithAt | undefined;
    if (!arr || typeof arr.length !== "number") return [];
    const result: SnapshotItem[] = [];
    const length = arr.length;
    for (let i = 0; i < length; i++) {
        const node = (arr.at ? arr.at(i) : arr[i]) as ItemNode | undefined;
        if (!node) continue;
        const text = toPlainText(node.text);
        const children = collectItems(node.items);
        result.push({ text, children });
    }
    return result;
}

function isPlaceholder(snapshot: ProjectSnapshot): boolean {
    if (!snapshot.items.length) return true;
    if (snapshot.items.length === 1) {
        const [first] = snapshot.items;
        if (first.text === "settings" && first.children.length === 0) {
            return true;
        }
    }
    return false;
}

const DEFAULT_CHILD_TEXTS = new Set([
    "First line: Test",
    "Second line: Yjs reflection",
    "Third line: Order check",
]);

function hasMeaningfulContent(snapshot: ProjectSnapshot): boolean {
    const hasNonDefaultChildren = (children: SnapshotItem[] | undefined): boolean => {
        if (!children || children.length === 0) return false;
        return children.some(child => {
            if (!DEFAULT_CHILD_TEXTS.has(child.text)) return true;
            return hasNonDefaultChildren(child.children);
        });
    };

    return snapshot.items.some(root => {
        if (hasNonDefaultChildren(root.children)) return true;
        // No non-default children; treat as placeholder if children exist but all default.
        return root.children === undefined || root.children.length === 0;
    });
}

export function saveProjectSnapshot(project: Project | undefined): void {
    if (!project || !hasWindowStorage()) return;
    // Never attribute a delayed write to whoever happens to be signed in now.
    const scope = boundRoomScope(project.ydoc);
    if (!scope) return;
    try {
        const snapshot: ProjectSnapshot = {
            title: project.title ?? "",
            items: collectItems(project.items),
        };
        if (isPlaceholder(snapshot)) return;
        if (!hasMeaningfulContent(snapshot)) return;
        const key = STORAGE_PREFIX + scope;
        const payload = JSON.stringify(snapshot);
        try {
            window.sessionStorage?.setItem(key, payload);
        } catch (_e) {
            logger.error(_e);
        }
        try {
            window.localStorage?.setItem(key, payload);
        } catch (_e) {
            logger.error(_e);
        }
    } catch (_e) {
        logger.error(_e);
    }
}

export function loadProjectSnapshot(
    title: string | undefined,
    projectId: string | undefined,
    uid: string | undefined,
): ProjectSnapshot | null {
    if (!projectId || !title || !hasWindowStorage()) return null;
    try {
        const key = STORAGE_PREFIX + roomScope(uid, projectRoomPath(projectId));
        const sources = [() => window.sessionStorage?.getItem(key), () => window.localStorage?.getItem(key)];
        for (const get of sources) {
            try {
                const raw = get();
                if (!raw) continue;
                const data = JSON.parse(raw) as ProjectSnapshot;
                if (!data || data.title !== title || !Array.isArray(data.items)) continue;
                return data;
            } catch (_e) {
                logger.error(_e);
            }
        }
        return null;
    } catch {
        return null;
    }
}

function markdownFromItems(items: SnapshotItem[], depth = 0, lines: string[] = []): string[] {
    const indent = "  ".repeat(depth);
    for (const item of items) {
        lines.push(`${indent}- ${item.text}`);
        markdownFromItems(item.children, depth + 1, lines);
    }
    return lines;
}

export function snapshotToMarkdown(snapshot: ProjectSnapshot): string {
    return markdownFromItems(snapshot.items).join("\n");
}

function opmlFromItems(items: SnapshotItem[], output: string[]): void {
    for (const item of items) {
        output.push(`<outline text="${escapeHtml(item.text)}">`);
        opmlFromItems(item.children, output);
        output.push("</outline>");
    }
}

export function snapshotToOpml(snapshot: ProjectSnapshot): string {
    const output: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', "<opml><body>"];
    opmlFromItems(snapshot.items, output);
    output.push("</body></opml>");
    return output.join("");
}

export function snapshotToProject(snapshot: ProjectSnapshot): Project {
    const project = Project.createInstance(snapshot.title || "Untitled Project");

    for (const root of snapshot.items) {
        const page = project.addPage(root.text, "snapshot");
        populateChildren(page.items, root.children);
    }

    return project;
}

interface ItemsWithAddNode {
    addNode?: (source: string) => ItemNodeWithUpdateText | undefined;
}

interface ItemNodeWithUpdateText {
    updateText?: (text: string) => void;
    items?: unknown;
}

function populateChildren(items: unknown, children: SnapshotItem[]) {
    if (!items) return;
    const itemsTyped = items as ItemsWithAddNode;
    for (const child of children) {
        const node = itemsTyped.addNode ? itemsTyped.addNode("snapshot") : undefined;
        if (!node) continue;
        if (node.updateText) {
            node.updateText(child.text);
        }
        populateChildren(node.items, child.children);
    }
}

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export function createSnapshotClient(projectName: string, project: Project): unknown {
    const client = {
        containerId: `snapshot-${encodeURIComponent(projectName || "")}`,
        clientId: `snapshot-${Date.now().toString(16)}`,
        getProject: () => project,
        getTree: () => project.items,
        isContainerConnected: true,
        getAllData: () => projectToAllData(project),
        getTreeAsJson: () => projectToAllData(project),
        dispose: () => {},
        get connectionState() {
            return "Connected";
        },
        getConnectionStateString() {
            return "Connected";
        },
    };
    try {
        if (typeof window !== "undefined") {
            const registry =
                (window as unknown as { __YJS_CLIENT_REGISTRY__?: { set: (key: string, value: unknown) => void; }; })
                    .__YJS_CLIENT_REGISTRY__;
            if (registry?.set) {
                const key = `snapshot:${projectName}:${Date.now().toString(16)}`;
                registry.set(key, [client, project]);
            }
        }
    } catch (_e) {
        logger.error(_e);
    }
    return client;
}

interface WalkableNode {
    id?: unknown;
    text?: { toString?: () => string; } | string;
    items?: unknown;
}

function projectToAllData(project: Project): Record<string, unknown> {
    const walk = (items: unknown): unknown[] => {
        const arr = items as ArrayLikeWithAt | undefined;
        if (!arr || typeof arr.length !== "number") return [];
        const result: unknown[] = [];
        const length = arr.length;
        for (let i = 0; i < length; i++) {
            const node = (arr.at ? arr.at(i) : arr[i]) as WalkableNode | undefined;
            if (!node) continue;
            const textValue = node.text;
            const text = typeof textValue === "object" && textValue?.toString
                ? textValue.toString()
                : String(textValue ?? "");
            result.push({
                id: String(node.id ?? i),
                text,
                items: walk(node.items),
            });
        }
        return result;
    };
    return { items: walk(project.items) };
}
