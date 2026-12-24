import { Router } from "express";
import { getAuth } from "firebase-admin/auth";
import { FieldPath, getFirestore, type Timestamp } from "firebase-admin/firestore";
import { isDeepStrictEqual } from "node:util";
import * as Y from "yjs";
import { z } from "zod";
import { accountSchema, isAgentId } from "./agent-authority.js";
import { isDemoProjectSlug } from "./demo-projects.js";
import type { LiveRoomHost } from "./mcp/live-room.js";
import { assertLiveOutline } from "./mcp/outliner-read-service.js";
import { parseRoom } from "./room-validator.js";

const id = z.string().min(1);
const request = z.strictObject({ projectId: id, itemKey: id, itemId: id, commentIds: z.array(id).min(1) });
type Target = z.infer<typeof request>;
type Access = (uid: string, projectId: string) => Promise<boolean>;
type Viewer = { uid: string; admin: boolean; incarnation?: string; };
type Hint = { commentId: string; id: string; name: string; kind: "human" | "agent"; owner?: "you"; };

function firebaseSource(token: string, projectId: string) {
    const auth = getAuth();
    const db = getFirestore();
    const roster = db.collection("projectUsers").doc(projectId);
    const versions = new Map<string, Timestamp>();
    return {
        db,
        versions,
        async viewer(): Promise<Viewer | undefined> {
            const claims = await auth.verifyIdToken(token, true);
            if (claims.agentId || claims.firebase.tenant || claims.firebase.sign_in_provider === "anonymous") return;
            const user = await auth.getUser(claims.uid);
            if (user.disabled) return;
            const custom = user.customClaims;
            const marker = z.uuid().safeParse(custom?.agentOwnerIncarnation).data;
            return {
                uid: user.uid,
                admin: claims.role === "admin" && custom?.role === "admin",
                incarnation: marker && marker === claims.agentOwnerIncarnation ? marker : undefined,
            };
        },
        async members(): Promise<string[]> {
            const doc = await roster.get();
            return doc.exists ? z.array(id).parse(doc.get("accessibleUserIds")) : [];
        },
        async humans(ids: string[]) {
            const result = await auth.getUsers(ids.map(uid => ({ uid })));
            return {
                users: result.users.map(({ uid, displayName }) => ({ uid, displayName })),
                missing: result.notFound.map(entry => "uid" in entry ? entry.uid : undefined),
            };
        },
        async agents(ids: string[], owner?: Viewer) {
            let query = db.collection("agentAccounts").where(FieldPath.documentId(), "in", ids);
            if (owner) {
                query = query.where("ownerUid", "==", owner.uid).where("incarnation", "==", owner.incarnation);
            }
            return (await query.get()).docs.map(doc => {
                versions.set(doc.ref.path, doc.updateTime);
                return { key: doc.id, data: doc.data() as unknown };
            });
        },
    };
}
type Source = ReturnType<typeof firebaseSource>;

// A thread is already open in the editor. Never initialize a missing room,
// item or comments array. The ordered tree stores each node under its key.
function capture(host: LiveRoomHost, target: Target) {
    const room = "projects/" + target.projectId;
    const doc = host.documents.get(room);
    if (!doc) return;
    assertLiveOutline(host, room, doc);
    const node = doc.getMap<Y.Map<unknown>>("orderedTree").get(target.itemKey);
    const item = node?.get("value");
    if (!(item instanceof Y.Map) || item.get("id") !== target.itemId) return;
    const comments = item.get("comments");
    if (!(comments instanceof Y.Array)) return;
    const wanted = new Set(target.commentIds);
    const records = new Map<string, { row: Y.Map<unknown>; author: string; }>();
    for (const row of comments) {
        if (!(row instanceof Y.Map)) return;
        const key = row.get("id");
        if (!wanted.has(key)) continue;
        const author = row.get("author");
        if (records.has(key) || typeof author !== "string") return;
        records.set(key, { row, author });
    }
    if (records.size !== wanted.size) return;
    return { doc, item, records };
}

async function labels(source: Source, viewer: Viewer, members: string[], authors: Set<string>) {
    const roster = new Set(members);
    const names = new Map<string, Omit<Hint, "commentId">>();
    const eligible = [...authors].filter(uid => uid === viewer.uid || roster.has(uid));
    const humans = eligible.filter(uid => uid.length > 0 && uid.length <= 128);
    for (let i = 0; i < humans.length; i += 100) {
        const batch = humans.slice(i, i + 100);
        const { users, missing } = await source.humans(batch);
        const remaining = new Set(batch);
        for (const uid of [...missing, ...users.map(user => user.uid)]) {
            if (!uid || !remaining.delete(uid)) return;
        }
        if (remaining.size) return;
        for (const user of users) {
            if (user.displayName?.trim()) names.set(user.uid, { id: user.uid, name: user.displayName, kind: "human" });
        }
    }
    // Auth UIDs cannot overlap the longer registry IDs. Off-roster records
    // require the same owner and incarnation as the account management API.
    for (const owned of [false, true]) {
        if (owned && !viewer.incarnation) continue;
        const ids = [...authors].filter(uid => isAgentId(uid) && roster.has(uid) !== owned);
        for (let i = 0; i < ids.length; i += 30) {
            const batch = ids.slice(i, i + 30);
            const remaining = new Set(batch);
            for (const { key, data } of await source.agents(batch, owned ? viewer : undefined)) {
                const agent = accountSchema.parse(data);
                if (agent.id !== key || !remaining.delete(key)) return;
                const mine = agent.ownerUid === viewer.uid && agent.incarnation === viewer.incarnation;
                if ((owned || agent.state === "deleted") && !mine) continue;
                names.set(key, {
                    id: key,
                    kind: "agent",
                    name: agent.name,
                    ...(mine ? { owner: "you" as const } : {}),
                });
            }
        }
    }
    return names;
}

// Auth is a separate producer. After revalidating the caller, take one
// Firestore snapshot of all resource-side evidence needed for disclosure.
// Registry versions bind the exact state, owner, incarnation and name read
// during lookup. Legacy membership grants room access only.
function confirmDisclosure(source: Source, project: string, viewer: Viewer, members: string[]) {
    const { db, versions } = source;
    const primary = db.collection("projectUsers").doc(project);
    const legacy = db.collection("containerUsers").doc(project);
    const agents = Array.from(versions.keys(), path => db.doc(path));
    return db.runTransaction(async transaction => {
        const [roster, fallback, ...accounts] = await transaction.getAll(primary, legacy, ...agents);
        if (roster?.ref.path !== primary.path || fallback?.ref.path !== legacy.path) return false;
        const current = roster.exists ? z.array(id).parse(roster.get("accessibleUserIds")) : [];
        if (viewer.admin && !isDeepStrictEqual(current, members)) return false;
        if (!current.includes(viewer.uid)) {
            if (!fallback.exists || !z.array(id).parse(fallback.get("accessibleUserIds")).includes(viewer.uid)) {
                return false;
            }
        }
        const remaining = new Map(versions);
        for (const account of accounts) {
            const version = remaining.get(account.ref.path);
            if (!account.exists || !version || !account.updateTime?.isEqual(version)) return false;
            remaining.delete(account.ref.path);
        }
        return remaining.size === 0;
    }, { readOnly: true });
}

async function commentHints(host: LiveRoomHost, access: Access, source: Source, target: Target): Promise<Hint[]> {
    const project = target.projectId;
    const viewer = await source.viewer();
    if (!viewer || !await access(viewer.uid, project)) return [];
    const members = viewer.admin ? await source.members() : [];
    const before = capture(host, target);
    if (!before) return [];
    const authors = new Set([...before.records.values()].map(record => record.author));
    const names = await labels(source, viewer, members, authors);
    if (!names?.size || !await access(viewer.uid, project)) return [];
    if (!isDeepStrictEqual(viewer, await source.viewer())) return [];
    if (!await confirmDisclosure(source, project, viewer, members)) return [];
    // Keep live record recapture and result filtering synchronous from here.
    const after = capture(host, target);
    if (!after || before.doc !== after.doc || before.item !== after.item) return [];
    const hints: Hint[] = [];
    for (const [commentId, { row, author }] of before.records) {
        const current = after.records.get(commentId);
        if (current?.row !== row || current.author !== author) return [];
        const label = names.get(author);
        if (label) hints.push({ commentId, ...label });
    }
    return hints;
}

// This is the entire request decision. Only the storage and authentication
// producers depend on Firebase. No client-provided field conveys authority.
export async function readCommentIdentities(
    host: LiveRoomHost,
    access: Access,
    body: unknown,
    sourceFor: (projectId: string) => Source,
): Promise<{ identities: Hint[]; }> {
    const target = request.safeParse(body).data;
    if (
        !target || isDemoProjectSlug(target.projectId)
        || parseRoom("projects/" + target.projectId)?.project !== target.projectId
    ) {
        return { identities: [] };
    }
    try {
        return { identities: await commentHints(host, access, sourceFor(target.projectId), target) };
    } catch {
        return { identities: [] };
    }
}

export function createCommentIdentityRouter(host: LiveRoomHost, access: Access) {
    const router = Router();
    router.post("/", async (req, res) => {
        res.set("Cache-Control", "no-store");
        const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (!token) return res.sendStatus(401);
        return res.json(await readCommentIdentities(host, access, req.body, project => firebaseSource(token, project)));
    });
    return router;
}
