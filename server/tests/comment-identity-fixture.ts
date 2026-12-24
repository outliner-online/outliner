import { Hocuspocus } from "@hocuspocus/server";
import { expect } from "chai";
import { type Firestore, Timestamp } from "firebase-admin/firestore";
import { checkContainerAccess } from "../src/access-control.js";
import { readCommentIdentities } from "../src/comment-identities.js";
import { openLiveRoom } from "../src/mcp/live-room.js";
import { Project } from "../src/schema/app-schema.js";

export const agent = (i: number) => "agent:" + i.toString(16).padStart(128, "0");
const incarnation = "fc42ae7b-b887-43ae-936c-ba1ed12ce7a9";

export function commentFixture() {
    const cleanup: (() => Promise<void>)[] = [];
    afterEach(async () => {
        for (const close of cleanup.splice(0)) await close();
    });

    return async function fixture(authors: string[]) {
        const host = new Hocuspocus({ quiet: true });
        const connection = await openLiveRoom(host, "projects/p", "me", {});
        cleanup.push(async () => {
            await connection.disconnect();
        });
        const item = Project.fromDoc(connection.document!).addPage("Page", "me").items.addNode("me");
        const commentIds = authors.map(author => item.addComment(author, "Example").id);
        const target = { projectId: "p", itemKey: item.key, itemId: item.id, commentIds };
        const calls: string[][] = [];
        const state = {
            projectUsers: ["me", ...authors],
            containerUsers: [] as string[],
            viewer: { uid: "me", admin: true, incarnation: incarnation as string | undefined },
            name: "Scout",
            deleted: false,
            current: true,
            incomplete: false,
        };
        const versions = new Map<string, Timestamp>();
        const batches: string[][] = [];
        const beforeSnapshot = { run: () => {} };
        // Only the resource documents are synthetic. Both ACL branches run
        // through the same checkContainerAccess used by the WebSocket server.
        const db = {
            doc: (path: string) => ({ path }),
            async runTransaction(read: (tx: unknown) => Promise<boolean>, options: { readOnly: boolean; }) {
                if (!options.readOnly) throw new Error("Expected read-only transaction");
                beforeSnapshot.run();
                const primary = [...state.projectUsers];
                const legacy = [...state.containerUsers];
                const incomplete = state.incomplete;
                const stamp = Timestamp.fromMillis(state.current ? 1 : 2);
                return read({
                    getAll: async (...refs: { path: string; }[]) => {
                        batches.push(refs.map(ref => ref.path));
                        return (incomplete ? refs.slice(0, 2) : refs).map(ref => ({
                            ref,
                            exists: true,
                            get: () => ref.path === "projectUsers/p" ? primary : legacy,
                            updateTime: stamp,
                        }));
                    },
                });
            },
            collection: (key: "projectUsers" | "containerUsers") => ({
                doc: (project: string) => ({
                    path: key + "/" + project,
                    get: async () => ({ exists: project === "p", data: () => ({ accessibleUserIds: state[key] }) }),
                }),
            }),
        } as unknown as Firestore;
        const access = (uid: string, project: string) => checkContainerAccess(uid, project, db);
        const source: ReturnType<Parameters<typeof readCommentIdentities>[3]> = {
            viewer: async () => ({ ...state.viewer }),
            members: async () => [...state.projectUsers],
            db,
            versions,
            humans: async ids => {
                calls.push(ids);
                return { users: ids.map(uid => ({ uid, displayName: "Ada" })), missing: [] };
            },
            agents: async (ids, owner) => {
                calls.push(ids);
                if (state.deleted) expect(owner).to.deep.equal(state.viewer);
                for (const key of ids) versions.set("agentAccounts/" + key, Timestamp.fromMillis(1));
                return ids.map(key => ({
                    key,
                    data: {
                        id: key,
                        ownerUid: "me",
                        incarnation,
                        generation: 0,
                        name: state.name,
                        state: state.deleted ? "deleted" : "active",
                    },
                }));
            },
        };
        return {
            state,
            item,
            target,
            calls,
            source,
            batches,
            beforeSnapshot,
            read: async () => {
                versions.clear();
                return (await readCommentIdentities(host, access, target, () => source)).identities;
            },
        };
    };
}
