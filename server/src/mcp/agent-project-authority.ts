import { getFirestore, type Transaction } from "firebase-admin/firestore";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentAuthorization } from "../oauth/tokens.js";
import { McpReadError } from "./mcp-error.js";

type ProjectAccess = (uid: string, projectId: string) => Promise<boolean>;
export type AgentProjectAccess = (uid: string, projectId: string, tx: Transaction) => Promise<boolean>;

export class AgentProjectAuthority {
    constructor(
        readonly grant: AgentAuthorization,
        private readonly checkAccess: AgentProjectAccess,
    ) {}

    async authorize(projectId?: string): Promise<void> {
        try {
            if (projectId === undefined) {
                await this.grant.assertCurrent();
                return;
            }
            // Read the grant, account and membership on the same Firestore
            // transaction so one check cannot outlive a concurrent revocation
            // while the other check is still reading.
            await getFirestore().runTransaction(async tx => {
                if (!await this.checkAccess(this.grant.uid, projectId, tx)) {
                    throw new McpReadError("forbidden", "Project is inaccessible");
                }
                await this.grant.assertCurrent(tx);
            });
            if (this.grant.expiresAtMs <= Date.now()) throw new McpReadError("forbidden", "Project is inaccessible");
        } catch {
            throw new McpReadError("forbidden", "Project is inaccessible");
        }
    }

    async accessibleProjects(projectIds: string[]): Promise<Set<string>> {
        if (!projectIds.length) {
            await this.authorize();
            return new Set();
        }
        try {
            const allowed = await getFirestore().runTransaction(async tx => {
                const projects = new Set<string>();
                for (const id of new Set(projectIds)) {
                    if (await this.checkAccess(this.grant.uid, id, tx)) projects.add(id);
                }
                await this.grant.assertCurrent(tx);
                return projects;
            });
            if (this.grant.expiresAtMs <= Date.now()) throw new Error("Grant expired");
            return allowed;
        } catch {
            throw new McpReadError("forbidden", "Authority is unavailable");
        }
    }
}

// The grant is scoped to one MCP tool dispatch, including nested SQL and room
// work. Calls using these services outside MCP retain their existing authority.
export const agentProjectAuthority = new AsyncLocalStorage<AgentProjectAuthority>();

export function mcpProjectAccess(checkAccess: ProjectAccess): ProjectAccess {
    return async (uid, projectId) => {
        const authority = agentProjectAuthority.getStore();
        if (!authority) return checkAccess(uid, projectId);
        if (uid !== authority.grant.uid) return false;
        try {
            await authority.authorize(projectId);
            return true;
        } catch {
            return false;
        }
    };
}
