import type {
    NotificationRule,
    NotificationSettings,
    NotificationSettingsChange,
    NotificationTarget,
} from "../../../shared/src/notifications/notification-settings.js";
import { normalizeNotificationRule } from "../../../shared/src/notifications/notification-settings.js";
import type { NotificationObservationStatus } from "./observation-runtime.js";
import { compareRuleIds, NotificationSettingsStore, NotificationSettingsStoreError } from "./settings-store.js";

export interface NotificationTargetAuthority {
    assertTarget(uid: string, target: NotificationTarget): Promise<void>;
    listTargets(uid: string, projectId: string): Promise<NotificationTargetSummary[]>;
}
export interface NotificationTargetSummary {
    objectId: string;
    kind: "grid" | "calendar" | "kanban";
    name: string;
    contextShape: string;
}
export class NotificationSettingsValidationError extends Error {}
export class NotificationSettingsService {
    private readonly listeners = new Set<(change: { uid: string; revision: number; }) => void>();
    private observationStatus?: (uid: string) => readonly NotificationObservationStatus[];
    constructor(readonly store: NotificationSettingsStore, private readonly authority: NotificationTargetAuthority) {}
    get(uid: string): NotificationSettings {
        return this.store.get(uid);
    }
    enabled(uid: string): NotificationRule[] {
        return this.store.enabled(uid);
    }
    setObservationStatusProvider(provider: (uid: string) => readonly NotificationObservationStatus[]): void {
        this.observationStatus = provider;
    }
    getObservationStatus(uid: string): readonly NotificationObservationStatus[] {
        if (this.observationStatus) return this.observationStatus(uid);
        return this.get(uid).rules.flatMap(rule => (["mcp", "mobile"] as const).map(channel => ({
            ruleId: rule.ruleId,
            channel,
            state: rule.enabled && rule.channels[channel] ? "blocked" as const : "disabled" as const,
            ...(rule.enabled && rule.channels[channel] ? { reason: "unavailable" as const } : {}),
        })));
    }
    async listTargets(uid: string, input: { projectId: string; limit: number; cursor?: string; }) {
        let after: { kind: NotificationTargetSummary["kind"]; objectId: string; } | undefined;
        if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
            throw new NotificationSettingsValidationError("limit must be 1..100");
        }
        if (input.cursor !== undefined) {
            try {
                const decoded: unknown = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
                if (
                    !decoded || typeof decoded !== "object" || Array.isArray(decoded)
                    || Object.keys(decoded).sort().join(",") !== "kind,objectId,projectId"
                ) throw new Error("invalid cursor shape");
                const value = decoded as { projectId?: unknown; kind?: unknown; objectId?: unknown; };
                if (
                    value.projectId !== input.projectId
                    || (value.kind !== "grid" && value.kind !== "calendar" && value.kind !== "kanban")
                    || typeof value.objectId !== "string" || value.objectId.length < 1 || value.objectId.length > 200
                ) throw new Error("invalid cursor value");
                after = { kind: value.kind, objectId: value.objectId };
            } catch {
                throw new NotificationSettingsValidationError("cursor is invalid");
            }
        }
        const targets = await this.authority.listTargets(uid, input.projectId);
        const compare = (target: Pick<NotificationTargetSummary, "kind" | "objectId">, cursor: typeof after) =>
            target.kind.localeCompare(cursor!.kind) || target.objectId.localeCompare(cursor!.objectId);
        const remaining = after ? targets.filter(target => compare(target, after) > 0) : targets;
        const page = remaining.slice(0, input.limit);
        const last = page[page.length - 1];
        return {
            projectId: input.projectId,
            targets: page,
            ...(last && page.length < remaining.length
                ? {
                    cursor: Buffer.from(JSON.stringify({
                        projectId: input.projectId,
                        kind: last.kind,
                        objectId: last.objectId,
                    })).toString("base64url"),
                }
                : {}),
        };
    }
    async update(
        uid: string,
        change: Omit<NotificationSettingsChange, "upsert"> & { upsert: unknown[]; },
        agent?: {
            uid: string;
            authorizeSelection(projectIds: string[]): Promise<void>;
        },
    ) {
        if (
            !Number.isSafeInteger(change.expectedRevision) || change.expectedRevision < 0
            || !Array.isArray(change.upsert)
            || !Array.isArray(change.removeRuleIds)
        ) throw new NotificationSettingsValidationError("invalid settings change");
        const original = agent ? this.get(uid) : undefined;
        if (original && original.revision !== change.expectedRevision) {
            throw new NotificationSettingsStoreError("stale_revision", "settings revision is stale");
        }
        const byId = new Map((original?.rules ?? []).map(rule => [rule.ruleId, rule]));
        const preserveTarget = new Set<string>();
        let upsert: NotificationRule[];
        try {
            upsert = change.upsert.map(rule => {
                if (!agent || !rule || typeof rule !== "object" || "target" in rule) {
                    return normalizeNotificationRule(rule);
                }
                const existing = "ruleId" in rule && typeof rule.ruleId === "string"
                    ? byId.get(rule.ruleId)
                    : undefined;
                if (!existing) throw new Error("An existing rule is required when omitting target");
                const normalized = normalizeNotificationRule({ ...existing, ...rule, target: existing.target });
                preserveTarget.add(normalized.ruleId);
                return normalized;
            });
        } catch (error) {
            throw new NotificationSettingsValidationError(error instanceof Error ? error.message : "invalid rule");
        }
        const upsertIds = new Set(upsert.map(rule => rule.ruleId));
        const removes = new Set(change.removeRuleIds);
        if (
            upsertIds.size !== upsert.length || removes.size !== change.removeRuleIds.length
            || change.removeRuleIds.some(id =>
                typeof id !== "string" || id.length < 1 || id.length > 200 || upsertIds.has(id)
            )
        ) throw new NotificationSettingsValidationError("duplicate or conflicting rule operations");
        const selections = upsert.filter(rule => !preserveTarget.has(rule.ruleId));
        for (const rule of selections) await this.authority.assertTarget(agent?.uid ?? uid, rule.target);
        if (!agent) {
            for (const rule of this.get(uid).rules) byId.set(rule.ruleId, rule);
        }
        for (const id of removes) byId.delete(id);
        for (const rule of upsert) byId.set(rule.ruleId, rule);
        const rules = [...byId.values()].sort((a, b) => compareRuleIds(a.ruleId, b.ruleId));
        if (
            rules.length > 128
            || Buffer.byteLength(JSON.stringify({ revision: change.expectedRevision + 1, rules })) > 65536
        ) throw new NotificationSettingsValidationError("settings limits exceeded");
        const priorRevision = change.expectedRevision;
        if (agent) await agent.authorizeSelection(selections.map(rule => rule.target.projectId));
        const outcome = this.store.apply(uid, change.expectedRevision, rules);
        if (outcome.applied) {
            for (const listener of this.listeners) {
                try {
                    listener({ uid, revision: outcome.settings.revision });
                } catch { /* commit remains authoritative */ }
            }
        }
        return { applied: outcome.applied, priorRevision, settings: outcome.settings };
    }
    onCommittedChange(listener: (change: { uid: string; revision: number; }) => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
}
