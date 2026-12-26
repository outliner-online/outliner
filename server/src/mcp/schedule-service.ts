import type { Hocuspocus, onStoreDocumentPayload } from "@hocuspocus/server";
import { loadModule, parseSync } from "libpg-query";
import { DateTime } from "luxon";
import * as Y from "yjs";
import {
    parseScheduleSqlIdentifiers,
    resolveScheduleTargetPlaceholder,
    validateScheduleRuleDtstart,
    validateScheduleRuleRRule,
    validateScheduleRuleSql,
    validateScheduleRuleTimezone,
} from "../../../shared/src/services/scheduleRuleValidation.js";
import type { DocumentLoader } from "../persistence.js";
import { computeNextRunAt, computeOccurrencesAfter } from "../scheduler/schedule-indexer.js";
import { agentProjectAuthority } from "./agent-project-authority.js";
import { McpEffectError, McpReadError } from "./mcp-error.js";
import { assertRevision, IdempotencyCache, type MutationResult, revisionOf } from "./mutation-contract.js";

await loadModule();

type PgNode = Record<string, unknown>;
const pgNode = (value: unknown): value is PgNode => typeof value === "object" && value !== null;

function pgNames(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const names = value.map(part => pgNode(part) && pgNode(part.String) ? part.String.sval : undefined);
    return names.every(name => typeof name === "string") ? names as string[] : undefined;
}

function numericLiteral(value: unknown): boolean {
    if (!pgNode(value)) return false;
    if (pgNode(value.A_Const)) {
        return pgNode(value.A_Const.ival) && typeof value.A_Const.ival.ival === "number"
            || pgNode(value.A_Const.fval) && typeof value.A_Const.fval.fval === "string";
    }
    if (!pgNode(value.A_Expr)) return false;
    const expression = value.A_Expr;
    const operator = pgNames(expression.name);
    return expression.kind === "AEXPR_OP"
        && expression.lexpr === undefined
        && operator?.length === 1
        && (operator[0] === "+" || operator[0] === "-")
        && numericLiteral(expression.rexpr);
}

function deterministicIdExpression(value: unknown, textConcatenationOperand = false): boolean {
    if (!pgNode(value)) return false;
    if (!textConcatenationOperand && numericLiteral(value)) return true;
    if (pgNode(value.A_Const)) {
        const constant = value.A_Const;
        return pgNode(constant.sval) && typeof constant.sval.sval === "string";
    }
    if (pgNode(value.FuncCall)) {
        const call = value.FuncCall;
        const name = pgNames(call.funcname);
        const args = Array.isArray(call.args) ? call.args : [];
        return (name?.length === 1 && name[0] === "current_setting"
            || name?.length === 2 && name[0] === "pg_catalog" && name[1] === "current_setting")
            && (!Array.isArray(call.agg_order) || call.agg_order.length === 0)
            && call.agg_filter === undefined
            && call.over === undefined
            && call.agg_within_group !== true
            && call.agg_star !== true
            && call.agg_distinct !== true
            && call.func_variadic !== true
            && args.length === 1 && pgNode(args[0]) && pgNode(args[0].A_Const)
            && pgNode(args[0].A_Const.sval) && args[0].A_Const.sval.sval === "job.occurrence";
    }
    if (pgNode(value.TypeCast)) {
        const cast = value.TypeCast;
        const typeName = pgNode(cast.typeName) ? cast.typeName : undefined;
        const type = pgNames(typeName?.names);
        return (type?.length === 1 && type[0] === "text"
            || type?.length === 2 && type[0] === "pg_catalog" && type[1] === "text")
            && (!Array.isArray(typeName?.arrayBounds) || typeName.arrayBounds.length === 0)
            && (!Array.isArray(typeName?.typmods) || typeName.typmods.length === 0)
            && typeName?.setof !== true
            && typeName?.pct_type !== true
            && deterministicIdExpression(cast.arg, textConcatenationOperand);
    }
    if (pgNode(value.A_Expr)) {
        const expression = value.A_Expr;
        const operator = pgNames(expression.name);
        return expression.kind === "AEXPR_OP"
            && (operator?.length === 1 && operator[0] === "||"
                || operator?.length === 2 && operator[0] === "pg_catalog" && operator[1] === "||")
            && deterministicIdExpression(expression.lexpr, true) && deterministicIdExpression(expression.rexpr, true);
    }
    return false;
}

export type Stored = string | boolean | number | undefined;
export type ScheduleReferenceKind = "write-target" | "sql-reference";
export interface ScheduleCandidate {
    targetTableId: string;
    sql: string;
    rrule: string;
    dtstart: string;
    timezone: string;
    enabled?: boolean;
    catchUp?: boolean;
    completedAt?: string;
    lastRunAt?: string;
    sqlAliasPolicyVersion?: number;
}
interface ScheduleUpdateReceipt extends MutationResult {
    ruleId: string;
    priorRevision: string;
    diff: Record<string, { before: unknown; after: unknown; }>;
    validation: Awaited<ReturnType<OutlinerScheduleService["validate"]>>;
}

// DirectConnection.disconnect passes its own context to the immediate store.
// A different connection's store in the same room cannot acknowledge this one.
const pendingStores = new WeakMap<object, (doc: Y.Doc) => void>();

export function acknowledgeScheduleStore({ lastContext, document }: onStoreDocumentPayload) {
    pendingStores.get(lastContext)?.(document);
}

interface ScheduleWrite {
    clientID: number;
    start: number;
    fields: [string, unknown][];
    receipt?: ScheduleUpdateReceipt;
}

function containsScheduleWrite(doc: Y.Doc, write: ScheduleWrite) {
    const { clientID, start, fields, receipt } = write;
    if (!receipt || Y.getState(doc.store, clientID) < start + fields.length) return false;
    const rule = doc.getMap<Y.Map<Stored>>("schedules").get(receipt.ruleId);
    // Each scalar map assignment creates one Yjs item. Check every original
    // item, including the SQL policy update, even if another writer set the
    // same value. Scheduler telemetry is independent of these assignments.
    return !!rule && fields.every(([field, value], index) => {
        const item = Y.getItem(doc.store, Y.createID(clientID, start + index));
        return !item.deleted && item.parent === rule && item.parentSub === field && rule.get(field) === value;
    });
}

interface SchedulePreviewer {
    previewScheduleRule(
        uid: string,
        projectId: string,
        candidate: ScheduleCandidate,
        occurrence: string,
        limit: number,
    ): Promise<{
        accepted: boolean;
        candidateRows: unknown[];
        truncated?: boolean;
        errors: unknown[];
        targetRevision?: string;
        tableRevisions?: Record<string, string>;
    }>;
    getTableRevision(uid: string, projectId: string, tableId: string): Promise<string>;
}
interface ScheduleCursorReader {
    getScheduleCursor(
        projectId: string,
        ruleId: string,
    ):
        | { nextRunAt: string; occurrenceSeq: number; }
        | undefined
        | Promise<{ nextRunAt: string; occurrenceSeq: number; } | undefined>;
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;
const FIELDS = [
    "name",
    "targetTableId",
    "sql",
    "rrule",
    "dtstart",
    "timezone",
    "enabled",
    "catchUp",
    "lastRunAt",
    "lastRunStatus",
    "lastRunError",
    // Execution telemetry the Schedules Manager reads (issue #5290):
    // `lastRunStartedAt` is when the most recent attempt began and
    // `lastSuccessfulRunAt` when the most recent success completed. The older
    // `lastRunAt` above stays what it always was — a completion-time
    // observation for the attempt regardless of its outcome.
    "lastRunStartedAt",
    "lastSuccessfulRunAt",
    "completedAt",
    "validationError",
    "skippedOccurrences",
    "sqlAliasPolicyVersion",
] as const;
const EDITABLE = new Set(["name", "targetTableId", "sql", "rrule", "dtstart", "timezone", "enabled", "catchUp"]);
const MAX_SCHEDULE_SQL_BYTES = 16 * 1024;
const MAX_SCHEDULE_TEXT_BYTES = 8 * 1024;
const MAX_SCHEDULE_ENTITY_BYTES = 32 * 1024;

/**
 * Snapshot and revision for one Schedule rule, as pure functions of its Y.Map
 * so any MCP surface reading the rule (get_schedule, get_table's embedded
 * write-target schedule) can compute the exact same expectedRevision token
 * that update_schedule_rule / update_table_schedule_sql check against.
 */
export function scheduleSnapshot(
    ruleId: string,
    rule: Y.Map<Stored>,
): Record<string, unknown> & { ruleId: string; } {
    return Object.fromEntries([
        ["ruleId", ruleId],
        ...FIELDS.flatMap(key => {
            const value = rule.get(key);
            return value === undefined ? [] : [[key, value]];
        }),
    ]) as Record<string, unknown> & { ruleId: string; };
}

export function scheduleRevision(ruleId: string, rule: Y.Map<Stored>): string {
    return revisionOf(scheduleSnapshot(ruleId, rule));
}

export class OutlinerScheduleService {
    private readonly idempotency = new IdempotencyCache();
    constructor(
        private readonly hocuspocus: Pick<Hocuspocus, "openDirectConnection">,
        private readonly canAccess: (uid: string, projectId: string) => Promise<boolean>,
        private readonly previewer?: SchedulePreviewer,
        private readonly cursorReader?: ScheduleCursorReader,
        private readonly loadDocument?: DocumentLoader,
    ) {}

    private async withProject<T>(
        uid: string,
        projectId: string,
        fn: (doc: Y.Doc) => T | Promise<T>,
        onStored?: (doc: Y.Doc) => void,
    ): Promise<T> {
        if (!ID.test(projectId)) throw new McpReadError("invalid_argument", "Invalid project ID");
        if (!await this.canAccess(uid, projectId)) throw new McpReadError("forbidden", "Project is inaccessible");
        const context = { context: { uid } };
        const connection = await this.hocuspocus.openDirectConnection(`projects/${projectId}`, context);
        try {
            const agent = agentProjectAuthority.getStore();
            if (agent) await agent.authorize(projectId);
            return await fn(connection.document as unknown as Y.Doc);
        } finally {
            if (onStored) pendingStores.set(context, onStored);
            try {
                await connection.disconnect();
            } finally {
                pendingStores.delete(context);
            }
        }
    }

    private snapshot(ruleId: string, rule: Y.Map<Stored>) {
        return scheduleSnapshot(ruleId, rule);
    }

    private revision(ruleId: string, rule: Y.Map<Stored>): string {
        return scheduleRevision(ruleId, rule);
    }

    private assertBoundedSchedule(value: Record<string, unknown>, label: string): void {
        const sqlBytes = Buffer.byteLength(String(value.sql ?? ""), "utf8");
        if (sqlBytes > MAX_SCHEDULE_SQL_BYTES) {
            throw new McpReadError("size_limit", `${label} SQL exceeds the 16 KiB limit`, {
                actualBytes: sqlBytes,
                limitBytes: MAX_SCHEDULE_SQL_BYTES,
            });
        }
        for (const field of ["name", "lastRunError", "validationError"] as const) {
            const bytes = Buffer.byteLength(String(value[field] ?? ""), "utf8");
            if (bytes > MAX_SCHEDULE_TEXT_BYTES) {
                throw new McpReadError("size_limit", `${label} ${field} exceeds the 8 KiB limit`, {
                    field,
                    actualBytes: bytes,
                    limitBytes: MAX_SCHEDULE_TEXT_BYTES,
                });
            }
        }
        const totalBytes = Buffer.byteLength(JSON.stringify(value), "utf8");
        if (totalBytes > MAX_SCHEDULE_ENTITY_BYTES) {
            throw new McpReadError("size_limit", `${label} exceeds the 32 KiB limit`, {
                actualBytes: totalBytes,
                limitBytes: MAX_SCHEDULE_ENTITY_BYTES,
            });
        }
    }

    /**
     * Plain-data snapshot of a Table registry entry (issue #5258). A
     * production entry also carries a live `doc: Y.Doc` subdocument
     * reference (see tableDocs.ts's createTable); hashing `table.entries()`
     * wholesale fed that runtime object into revisionOf's generic
     * canonicalizer and could throw deep inside it instead of returning a
     * usable registry-metadata revision. This is intentionally a
     * registry-only hash — it does not reflect the Table's schema or record
     * contents, which the caller must get from the authoritative
     * OutlinerRelationService.getTableRevision() when that matters (see
     * getSchedule's authoritativeTargetRevision override).
     */
    private tableRegistryDescriptor(tableId: string, table: Y.Map<unknown>): Record<string, unknown> {
        const sourceProjectId = table.get("sourceProjectId");
        const sourceTableId = table.get("sourceTableId");
        return {
            tableId,
            name: String(table.get("name") ?? ""),
            sqlName: String(table.get("sqlName") ?? ""),
            ...(typeof sourceProjectId === "string" ? { sourceProjectId } : {}),
            ...(typeof sourceTableId === "string" ? { sourceTableId } : {}),
        };
    }

    private references(doc: Y.Doc, candidate: ScheduleCandidate, analyzeSql = true): Array<{
        tableId: string;
        displayName: string;
        sqlName: string;
        kind: ScheduleReferenceKind;
        revision: string;
    }> {
        const tables = doc.getMap<Y.Map<unknown>>("yjsTables");
        const output = new Map<
            string,
            { tableId: string; displayName: string; sqlName: string; kind: ScheduleReferenceKind; revision: string; }
        >();
        const add = (tableId: string, kind: ScheduleReferenceKind) => {
            const table = tables.get(tableId);
            if (!table) return;
            const value = {
                tableId,
                displayName: String(table.get("name") ?? ""),
                sqlName: String(table.get("sqlName") ?? ""),
                kind,
                revision: revisionOf(this.tableRegistryDescriptor(tableId, table)),
            };
            output.set(`${kind}:${tableId}`, value);
        };
        add(candidate.targetTableId, "write-target");
        if (!analyzeSql) return [...output.values()];
        const identifiers = parseScheduleSqlIdentifiers(candidate.sql);
        tables.forEach((table, tableId) => {
            if (tableId === candidate.targetTableId) return;
            const name = String(table.get("sqlName") ?? "");
            if (name && (identifiers.has(name) || identifiers.has(name.toLowerCase()))) {
                add(tableId, "sql-reference");
            }
        });
        return [...output.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.tableId.localeCompare(b.tableId));
    }

    async listSchedules(
        uid: string,
        projectId: string,
        tableId?: string,
        referenceKind: "write-target" | "sql-reference" | "any" = "any",
        limit = 25,
        cursor?: string,
    ) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new McpReadError("invalid_argument", "limit must be 1..100");
        }
        if (tableId !== undefined && !ID.test(tableId)) throw new McpReadError("invalid_argument", "Invalid table ID");
        return this.withProject(uid, projectId, async doc => {
            if (tableId && !doc.getMap("yjsTables").has(tableId)) {
                throw new McpReadError("not_found", "Table not found");
            }
            let after = "";
            if (cursor) {
                try {
                    after = Buffer.from(cursor, "base64url").toString("utf8");
                } catch {
                    throw new McpReadError("invalid_argument", "Invalid cursor");
                }
                if (!ID.test(after) || Buffer.from(after).toString("base64url") !== cursor) {
                    throw new McpReadError("invalid_argument", "Invalid cursor");
                }
            }
            const matches = [...doc.getMap<Y.Map<Stored>>("schedules").entries()].sort(([a], [b]) => a.localeCompare(b))
                .flatMap(([ruleId, rule]) => {
                    if (ruleId.localeCompare(after) <= 0) return [];
                    const stored = this.snapshot(ruleId, rule);
                    this.assertBoundedSchedule(stored, "Stored Schedule");
                    const refs = this.references(doc, stored as unknown as ScheduleCandidate);
                    const kinds = refs.filter(ref => ref.tableId === tableId).map(ref => ref.kind);
                    if (tableId && (referenceKind === "any" ? kinds.length === 0 : !kinds.includes(referenceKind))) {
                        return [];
                    }
                    return [{
                        ruleId,
                        name: stored.name,
                        enabled: stored.enabled,
                        referenceKinds: tableId ? kinds : undefined,
                        lastRun: { status: stored.lastRunStatus, at: stored.lastRunAt, error: stored.lastRunError },
                        revision: this.revision(ruleId, rule),
                    }];
                });
            const schedules = matches.slice(0, limit);
            const truncated = matches.length > limit;
            return {
                schedules,
                page: {
                    limit,
                    truncated,
                    nextCursor: truncated
                        ? Buffer.from(schedules[schedules.length - 1]!.ruleId).toString("base64url")
                        : undefined,
                },
            };
        });
    }

    async getSchedule(uid: string, projectId: string, ruleId: string) {
        if (!ID.test(ruleId)) throw new McpReadError("invalid_argument", "Invalid rule ID");
        return this.withProject(uid, projectId, async doc => {
            const rule = doc.getMap<Y.Map<Stored>>("schedules").get(ruleId);
            if (!rule) throw new McpReadError("not_found", "Schedule not found");
            const stored = this.snapshot(ruleId, rule);
            this.assertBoundedSchedule(stored, "Stored Schedule");
            const validation = this.fieldValidation(stored as unknown as ScheduleCandidate);
            const targetExists = doc.getMap("yjsTables").has(String(stored.targetTableId ?? ""));
            if (!targetExists) {
                validation.targetTable = {
                    valid: false,
                    error: { code: "missing_target", message: "Target Table not found" },
                };
            }
            const refs = this.references(doc, stored as unknown as ScheduleCandidate, validation.sql.valid);
            const candidate = stored as unknown as ScheduleCandidate;
            const cursor = await this.cursorReader?.getScheduleCursor(projectId, ruleId);
            const occurrences = this.occurrences(candidate, 5, cursor?.nextRunAt);
            const authoritativeTargetRevision = this.previewer && candidate.targetTableId && targetExists
                ? await this.previewer.getTableRevision(uid, projectId, candidate.targetTableId)
                : undefined;
            const referencedTables = refs.map(ref =>
                ref.kind === "write-target" && authoritativeTargetRevision
                    ? { ...ref, revision: authoritativeTargetRevision }
                    : ref
            );
            return {
                ruleId,
                revision: this.revision(ruleId, rule),
                stored,
                derived: { validation, referencedTables, nextOccurrences: occurrences },
                "execution-status": Object.fromEntries(
                    [
                        "lastRunAt",
                        "lastRunStatus",
                        "lastRunError",
                        "lastRunStartedAt",
                        "lastSuccessfulRunAt",
                        "completedAt",
                        "validationError",
                        "skippedOccurrences",
                    ].flatMap(key => stored[key] === undefined ? [] : [[key, stored[key]]]),
                ),
            };
        });
    }

    private fieldValidation(
        candidate: ScheduleCandidate,
        requireExplicitAliases = candidate.sqlAliasPolicyVersion === 1,
    ): Record<string, { valid: boolean; error?: unknown; }> {
        const validation = {
            sql: validateScheduleRuleSql(candidate.sql, requireExplicitAliases),
            rrule: validateScheduleRuleRRule(candidate.rrule),
            dtstart: validateScheduleRuleDtstart(candidate.dtstart),
            timezone: validateScheduleRuleTimezone(candidate.timezone),
        };
        // Field syntax alone cannot establish that a local DTSTART exists in
        // its IANA timezone (for example, during a spring-forward gap). Use
        // the scheduler's own conversion so MCP preview/update acceptance has
        // exactly the same timing semantics as production indexing.
        if (validation.rrule.valid && validation.dtstart.valid && validation.timezone.valid) {
            const schedulerTiming = computeNextRunAt(candidate.rrule, candidate.dtstart, candidate.timezone, 0);
            if (schedulerTiming.state === "invalid") {
                validation.dtstart = {
                    valid: false,
                    error: schedulerTiming.error ?? "Invalid DTSTART for timezone",
                };
            }
        }
        return validation;
    }

    private occurrences(candidate: ScheduleCandidate, limit: number, indexedNextRunAt?: string): string[] {
        if (candidate.enabled === false || candidate.completedAt) return [];
        // The persisted execution timestamp is wall-clock completion time, not
        // the recurrence cursor. A slow job may finish after the next scheduled
        // instant. When the scheduler index is available, start at its exact
        // cursor so diagnostics include the same overdue occurrence.
        const lowerBound = indexedNextRunAt
            ? Date.parse(indexedNextRunAt) - 1
            : candidate.catchUp === false
            ? Date.now()
            : candidate.lastRunAt
            ? Date.parse(candidate.lastRunAt)
            : Number.NEGATIVE_INFINITY;
        try {
            return computeOccurrencesAfter(candidate.rrule, candidate.dtstart, candidate.timezone, lowerBound, limit);
        } catch {
            return [];
        }
    }

    async validate(
        uid: string,
        projectId: string,
        candidate: ScheduleCandidate,
        ruleId?: string,
        occurrence?: string,
        resultLimit = 25,
    ) {
        if (resultLimit < 1 || resultLimit > 100 || !Number.isInteger(resultLimit)) {
            throw new McpReadError("invalid_argument", "resultLimit must be 1..100");
        }
        return this.withProject(
            uid,
            projectId,
            doc => this.validateSnapshot(uid, projectId, doc, candidate, ruleId, occurrence, resultLimit),
        );
    }

    private async validateSnapshot(
        uid: string,
        projectId: string,
        doc: Y.Doc,
        candidate: ScheduleCandidate,
        ruleId?: string,
        occurrence?: string,
        resultLimit = 25,
        requireExplicitAliases = true,
    ) {
        this.assertBoundedSchedule(candidate as unknown as Record<string, unknown>, "Schedule candidate");
        // Public validation uses the strict default. Mutation callers may opt
        // into legacy-compatible validation only when SQL is unchanged.
        const fields = this.fieldValidation(candidate, requireExplicitAliases);
        const target = doc.getMap<Y.Map<unknown>>("yjsTables").get(candidate.targetTableId);
        const references = this.references(doc, candidate, fields.sql.valid);
        const missingTarget = !target;
        const defaultOccurrence =
            computeNextRunAt(candidate.rrule, candidate.dtstart, candidate.timezone, 0).next_run_at;
        const chosenOccurrence = occurrence
            ?? (defaultOccurrence ? DateTime.fromISO(defaultOccurrence).toUTC().toISO()! : undefined);
        const occurrenceError = occurrence !== undefined && !this.validOccurrence(occurrence)
            ? {
                field: "occurrence",
                code: "invalid_occurrence",
                message: "occurrence must be an ISO 8601 instant with Z or an offset",
            }
            : undefined;
        const fieldsAccepted = Object.values(fields).every(value => value.valid);
        const preview = fieldsAccepted && !missingTarget && !occurrenceError && chosenOccurrence && this.previewer
            ? await this.previewer.previewScheduleRule(uid, projectId, candidate, chosenOccurrence, resultLimit)
            : { accepted: fieldsAccepted && !missingTarget, candidateRows: [], errors: [] };
        return {
            accepted: fieldsAccepted && !missingTarget && !occurrenceError && preview.accepted,
            fieldValidation: fields,
            errors: missingTarget
                ? [{ field: "targetTableId", code: "missing_target", message: "Target Table not found" }]
                : occurrenceError
                ? [occurrenceError]
                : preview.errors,
            references,
            occurrence: chosenOccurrence,
            candidateRows: preview.candidateRows,
            truncated: preview.truncated,
            resultLimit,
            deterministicIds: this.deterministicIdEvidence(candidate.sql),
            revisions: {
                schedule: ruleId && doc.getMap<Y.Map<Stored>>("schedules").get(ruleId)
                    ? this.revision(ruleId, doc.getMap<Y.Map<Stored>>("schedules").get(ruleId)!)
                    : undefined,
                targetTable: preview.targetRevision ?? (target && this.previewer
                    ? await this.previewer.getTableRevision(uid, projectId, candidate.targetTableId)
                    : target
                    ? revisionOf(this.tableRegistryDescriptor(candidate.targetTableId, target))
                    : undefined),
                dependencies: Object.fromEntries(
                    references.filter(reference => reference.kind === "sql-reference").map(reference => [
                        reference.tableId,
                        preview.tableRevisions?.[reference.tableId] ?? reference.revision,
                    ]),
                ),
            },
            persisted: false,
        };
    }

    private validOccurrence(value: string): boolean {
        return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
            && DateTime.fromISO(value, { setZone: true }).isValid;
    }

    private deterministicIdEvidence(sql: string): { idempotent: boolean; evidence: string; } {
        const unavailable = (evidence: string) => ({ idempotent: false, evidence });
        try {
            const parsed = parseSync(sql) as unknown;
            if (!pgNode(parsed) || !Array.isArray(parsed.stmts) || parsed.stmts.length !== 1) {
                return unavailable("Deterministic ID evidence requires exactly one INSERT statement");
            }
            const statement = parsed.stmts[0];
            const insert = pgNode(statement) && pgNode(statement.stmt) && pgNode(statement.stmt.InsertStmt)
                ? statement.stmt.InsertStmt
                : undefined;
            if (!insert || !Array.isArray(insert.cols)) {
                return unavailable("INSERT omits an explicit lowercase id value");
            }
            const idIndexes = insert.cols.flatMap((column, index) =>
                pgNode(column) && pgNode(column.ResTarget) && column.ResTarget.name === "id" ? [index] : []
            );
            if (idIndexes.length !== 1) {
                return unavailable("INSERT must contain exactly one explicit lowercase id column");
            }
            const select = pgNode(insert.selectStmt) && pgNode(insert.selectStmt.SelectStmt)
                ? insert.selectStmt.SelectStmt
                : undefined;
            if (!select || !Array.isArray(select.valuesLists) || select.valuesLists.length === 0) {
                return unavailable("INSERT must use one or more explicit VALUES rows");
            }
            const expressions = select.valuesLists.map(row =>
                pgNode(row) && pgNode(row.List) && Array.isArray(row.List.items)
                    ? row.List.items[idIndexes[0]!]
                    : undefined
            );
            if (expressions.some(expression => expression === undefined)) {
                return unavailable("A VALUES row is missing its explicit id expression");
            }
            if (!expressions.every(expression => deterministicIdExpression(expression))) {
                return unavailable("At least one id expression is outside the supported deterministic subset");
            }
            return {
                idempotent: true,
                evidence: "Every explicit id expression repeats for the same supplied occurrence",
            };
        } catch {
            return unavailable("SQL could not be parsed for deterministic ID evidence");
        }
    }

    private async withScheduleUpdate(
        uid: string,
        projectId: string,
        update: (
            doc: Y.Doc,
            apply: (receipt: ScheduleUpdateReceipt, rule: Y.Map<Stored>, changes: Record<string, unknown>) => void,
        ) => Promise<ScheduleUpdateReceipt>,
    ) {
        let write: ScheduleWrite | undefined;
        const attempt = (doc: Y.Doc) =>
            update(doc, (receipt, rule, changes) => {
                const fields = Object.entries(changes);
                const { clientID } = doc;
                doc.transact(() => {
                    const start = Y.getState(doc.store, clientID);
                    try {
                        for (const [field, value] of fields) rule.set(field, value as Stored);
                    } finally {
                        // A partial write reserves the operation ID but has no receipt.
                        if (Y.getState(doc.store, clientID) > start) write = { clientID, start, fields };
                    }
                    // Capture completion before Yjs calls observers, which can throw.
                    if (write) write.receipt = receipt;
                });
            });
        let confirmed = false;
        let recovered = false;
        try {
            const result = await this.withProject(uid, projectId, attempt, doc => {
                // The disconnect's store started after our transaction. A Yjs
                // item still live at acknowledgement was in that checkpoint.
                if (write) confirmed = containsScheduleWrite(doc, write);
            });
            if (!write || !this.loadDocument) return { result, recovered };
        } catch (error) {
            if (!write) throw error;
            recovered = true;
        }

        // A resolved disconnect alone is insufficient: Hocuspocus swallows
        // store failures. Only read back when the checkpoint wasn't witnessed.
        if (!confirmed && write.receipt && this.loadDocument) {
            recovered = true;
            let stored: Y.Doc | undefined;
            try {
                stored = await this.loadDocument(`projects/${projectId}`);
                if (stored && containsScheduleWrite(stored, write)) confirmed = true;
            } catch {
                // Unreadable evidence leaves the effect unknown.
            } finally {
                stored?.destroy();
            }
        }
        return { result: confirmed ? write.receipt : undefined, recovered };
    }

    async update(
        uid: string,
        projectId: string,
        ruleId: string,
        changes: Record<string, unknown>,
        expectedRevision: string,
        dryRun?: boolean,
        operationId?: string,
        // Callers with their own tool identity (update_table_schedule_sql)
        // must pass a distinct namespace here: otherwise a client reusing one
        // operationId across both tools for the same ruleId could replay a
        // cached result for unrelated changes instead of running its own.
        idempotencyNamespace = "update_schedule_rule",
    ) {
        for (const key of Object.keys(changes)) {
            if (!EDITABLE.has(key)) throw new McpReadError("invalid_argument", `Field ${key} cannot be changed`);
        }
        const key = this.idempotency.key(
            idempotencyNamespace,
            uid,
            projectId,
            ruleId,
            dryRun ? undefined : operationId,
        );
        const { result: outcome, replayed } = await this.idempotency.run(
            key,
            () =>
                this.withScheduleUpdate(uid, projectId, async (doc, apply) => {
                    const rule = doc.getMap<Y.Map<Stored>>("schedules").get(ruleId);
                    if (!rule) throw new McpReadError("not_found", "Schedule not found");
                    const before = this.snapshot(ruleId, rule);
                    const priorRevision = this.revision(ruleId, rule);
                    assertRevision(expectedRevision, priorRevision, { ruleId });
                    const sqlChanged = changes.sql !== undefined && changes.sql !== before.sql;
                    const candidate = {
                        ...before,
                        ...changes,
                        ...(sqlChanged ? { sqlAliasPolicyVersion: 1 } : {}),
                    } as unknown as ScheduleCandidate;
                    const validation = await this.validateSnapshot(
                        uid,
                        projectId,
                        doc,
                        candidate,
                        ruleId,
                        undefined,
                        25,
                        sqlChanged || candidate.sqlAliasPolicyVersion === 1,
                    );
                    if (!validation.accepted) {
                        throw new McpReadError("validation_failed", "Schedule validation failed", { validation });
                    }
                    const receipt = {
                        ruleId,
                        applied: !dryRun,
                        priorRevision,
                        revision: dryRun ? priorRevision : revisionOf(candidate),
                        diff: Object.fromEntries(
                            Object.entries(changes).map(([field, after]) => [field, { before: before[field], after }]),
                        ),
                        validation,
                    };
                    if (!dryRun) {
                        const agent = agentProjectAuthority.getStore();
                        if (agent) await agent.authorize(projectId);
                        // Recheck immediately before the transaction. Yjs observers can
                        // synchronously change the rule while validation is computed.
                        if (agent && doc.getMap<Y.Map<Stored>>("schedules").get(ruleId) !== rule) {
                            throw new McpReadError("stale_revision", "Schedule changed during validation", { ruleId });
                        }
                        assertRevision(expectedRevision, this.revision(ruleId, rule), { ruleId });
                        apply(receipt, rule, sqlChanged ? { ...changes, sqlAliasPolicyVersion: 1 } : changes);
                    }
                    return receipt;
                }),
        );
        const { result, recovered } = outcome;
        // Recheck before exposing a recovered outcome, including on replay.
        // Agent requests also recheck their exact grant at final MCP disclosure.
        if ((recovered || !result) && !await this.canAccess(uid, projectId).catch(() => false)) {
            throw new McpEffectError("forbidden", "Project is inaccessible", {}, {
                applied: result ? result.applied && !replayed : null,
                replayed,
                newRevision: result?.revision,
            });
        }
        // Reject outside the cache so an unconfirmed write cannot run twice.
        if (!result) {
            throw new McpEffectError("internal_failure", "Schedule update could not be confirmed", {
                applied: null,
                replayed,
                reason: "persistence_unconfirmed",
            }, { applied: null, replayed });
        }
        return { ...result, applied: replayed ? false : result.applied, replayed };
    }

    /**
     * Resolve the one Schedule rule that writes to `tableId` (its
     * write-target), so a Table-centric caller never needs to discover a
     * ruleId through list_schedules first. Fails explicitly (issue #5253,
     * REQ-007) rather than silently picking a rule when the Table has none
     * or more than one — an ambiguous case must fall back to
     * update_schedule_rule with an explicit ruleId.
     */
    private resolveTableScheduleRuleId(doc: Y.Doc, tableId: string): string {
        if (!doc.getMap("yjsTables").has(tableId)) throw new McpReadError("not_found", "Table not found");
        const matches = [...doc.getMap<Y.Map<Stored>>("schedules").entries()]
            .filter(([, rule]) => rule.get("targetTableId") === tableId)
            .map(([ruleId]) => ruleId)
            .sort((a, b) => a.localeCompare(b));
        if (matches.length === 0) {
            throw new McpReadError("not_found", "Table has no applicable schedule", { tableId });
        }
        if (matches.length > 1) {
            throw new McpReadError(
                "invalid_argument",
                "Table has multiple schedules targeting it; use update_schedule_rule with an explicit ruleId",
                { tableId, candidateRuleIds: matches },
            );
        }
        return matches[0]!;
    }

    /**
     * Table-centric, field-specific mutation (issue #5253): replace only the
     * SQL of the Schedule that writes to `tableId`. Delegates to the exact
     * same validated, revision-guarded, idempotent update path as
     * update_schedule_rule so correcting scheduled SQL from a Table id
     * cannot accidentally touch the Table's title, schema, query
     * configuration, or any other schedule property (cadence, name, ...).
     */
    async updateTableScheduleSql(
        uid: string,
        projectId: string,
        tableId: string,
        sql: string,
        expectedRevision: string,
        dryRun?: boolean,
        operationId?: string,
    ) {
        if (!ID.test(tableId)) throw new McpReadError("invalid_argument", "Invalid table ID");
        const ruleId = await this.withProject(uid, projectId, doc => this.resolveTableScheduleRuleId(doc, tableId));
        const result = await this.update(
            uid,
            projectId,
            ruleId,
            { sql },
            expectedRevision,
            dryRun,
            operationId,
            "update_table_schedule_sql",
        );
        // Surface the SQL at the top level (issue #5253, REQ-009) so a client
        // can confirm the outcome without digging into `diff`: the persisted
        // value once applied, or the unchanged stored value for a dry run,
        // which never writes anything.
        return {
            projectId,
            tableId,
            ...result,
            sql: (dryRun ? result.diff.sql.before : result.diff.sql.after) as string,
        };
    }
}
