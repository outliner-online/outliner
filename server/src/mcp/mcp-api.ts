import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import crypto from "crypto";
import express from "express";
import * as z from "zod/v4";
import type { NotificationEventsService } from "../notifications/mcp-events-service.js";
import {
    type NotificationSettingsService,
    NotificationSettingsValidationError,
} from "../notifications/settings-service.js";
import { NotificationSettingsStoreError } from "../notifications/settings-store.js";
import { getOAuthIssuer } from "../oauth/config.js";
import { type AgentAuthorization, verifyAccessToken, verifyAgentAccessToken } from "../oauth/tokens.js";
import type { VerifiedOAuthAccessToken } from "../oauth/types.js";
import { mcpLogger as logger } from "../utils/log-manager.js";
import { type AgentProjectAccess, AgentProjectAuthority, agentProjectAuthority } from "./agent-project-authority.js";
import { recordMcpAudit } from "./audit-log.js";
import type { CreatePageTool } from "./create-page-tool.js";
import type { CreateTableTool } from "./create-table-tool.js";
import type { OutlinerKanbanCardMutationService } from "./kanban-card-mutations.js";
import type { KanbanDefinitionTools } from "./kanban-definition-tools.js";
import type { KanbanLifecycleTools } from "./kanban-lifecycle-tools.js";
import {
    KANBAN_RESPONSE_LIFECYCLE,
    type KanbanResponseLifecycle,
    type OutlinerKanbanReadService,
} from "./kanban-read-service.js";
import { McpEffectError } from "./mcp-error.js";
import { type McpErrorCode, McpReadError, OutlinerReadService } from "./outliner-read-service.js";
import { OutlinerRelationService } from "./relation-service.js";
import { OutlinerScheduleService } from "./schedule-service.js";
import { agentSettingsOutputSchemas, type OutlinerToolName, toolOutputSchemas } from "./tool-output-schemas.js";
import type { UpdateGridPresentationTool } from "./update-grid-presentation-tool.js";

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

const response = (value: z.infer<typeof z.json>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
});
/**
 * The MCP SDK's own tool-dispatch error handling discards everything a
 * thrown error carries except its message (see McpServer.createToolError),
 * so the shared error contract's `code` — the field clients need to tell a
 * stale_revision conflict from a forbidden-scope rejection — has to travel
 * inside the returned tool result instead of being thrown. This builds
 * that CallToolResult directly: isError: true with the structured contract
 * as JSON text.
 */
const errorResponse = (
    message: string,
    code: McpErrorCode,
    debug?: Record<string, unknown>,
    meta?: Record<string, unknown>,
) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ error: message, code, ...debug }) }],
    isError: true as const,
    ...(meta ? { _meta: meta } : {}),
});
/**
 * Every MCP tool declares the OAuth scope(s) it requires under
 * `_meta.securitySchemes` (issue #5257), mirroring the shape proposed for a
 * top-level Tool `securitySchemes` field (MCP SEP-1488: an array of scheme
 * objects, `{ type: "oauth2", scopes: [...] }`) — the installed
 * `@modelcontextprotocol/sdk` (1.30.0) has no first-party `securitySchemes`
 * support yet, so `_meta` is the only extensibility point that survives
 * `tools/list` serialization, but ChatGPT/MCP Apps SDK clients are documented
 * to also recognize this exact `_meta.securitySchemes` array as a legacy
 * mirror. A read-only tool advertises `outliner.read`; a mutation tool
 * advertises `outliner.read` *and* `outliner.write`, giving a client a
 * declarative signal for which tools need the broader write grant instead of
 * only discovering it after a call is rejected.
 */
const securitySchemesMeta = (requiresWrite: boolean) => ({
    securitySchemes: [
        { type: "oauth2", scopes: requiresWrite ? ["outliner.read", "outliner.write"] : ["outliner.read"] },
    ],
});
const safeLogDiagnostics = (debug: Record<string, unknown> | undefined) =>
    debug
        ? {
            stage: debug.stage,
            accessibleProjectCount: debug.accessibleProjectCount,
            authorizedCandidateCount: debug.authorizedCandidateCount,
            foundProjectWithoutEntity: debug.foundProjectWithoutEntity,
            entityKind: debug.entityKind,
            inputLength: debug.inputLength,
            pathnameLength: debug.pathnameLength,
            pathname: debug.pathname,
            projectSegment: debug.projectSegment,
            interpretedAs: debug.interpretedAs,
            lookupCondition: debug.lookupCondition,
            internalOperation: debug.internalOperation,
            directoryErrorCode: debug.directoryErrorCode,
            projectId: debug.projectId,
            descriptorState: debug.descriptorState,
            storedTitleType: debug.storedTitleType,
            storedTitleEqualsProjectId: debug.storedTitleEqualsProjectId,
        }
        : {};

/** The argument fields a zod input issue refers to (unrecognized keys included). */
const issueFields = (issue: z.core.$ZodIssue): string[] =>
    issue.code === "unrecognized_keys"
        ? issue.keys
        : [issue.path.length > 0 ? issue.path.map(String).join(".") : "(arguments)"];

export function createMcpRouter(
    service: OutlinerReadService,
    verifyToken: (
        token: string,
    ) => Pick<VerifiedOAuthAccessToken, "uid" | "scope"> & Partial<VerifiedOAuthAccessToken> = verifyAccessToken,
    configuredIssuer?: string,
    relationService?: OutlinerRelationService,
    scheduleService?: OutlinerScheduleService,
    tableCreation?: CreateTableTool,
    gridPresentationTool?: UpdateGridPresentationTool,
    kanbanService?: OutlinerKanbanReadService,
    kanbanMutations?: OutlinerKanbanCardMutationService,
    kanbanDefinitionTools?: KanbanDefinitionTools,
    kanbanLifecycle?: KanbanLifecycleTools,
    notificationSettings?: NotificationSettingsService,
    notificationEvents?: NotificationEventsService,
    pages?: CreatePageTool,
    agentProjectAccess?: AgentProjectAccess,
) {
    const router = express.Router();
    const issuer = () => configuredIssuer ?? getOAuthIssuer();
    const resourceMetadata = () => `${issuer()}/.well-known/oauth-protected-resource/mcp`;
    const challenge = () => `Bearer resource_metadata="${resourceMetadata()}"`;
    /**
     * A rejection tied to a missing OAuth scope carries a standards-shaped
     * insufficient_scope challenge in `_meta["mcp/www_authenticate"]` (issue
     * #5257), so an MCP/ChatGPT client can trigger step-up reauthorization
     * instead of only seeing a structured `forbidden` error body.
     */
    const insufficientScopeMeta = (message: string, scope: string) => ({
        "mcp/www_authenticate": `Bearer error="insufficient_scope", `
            + `error_description="${message}", scope="${scope}", `
            + `resource_metadata="${resourceMetadata()}"`,
    });

    router.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
        res.json({
            resource: `${issuer()}/mcp`,
            authorization_servers: [issuer()],
            bearer_methods_supported: ["header"],
            scopes_supported: ["outliner.read", "outliner.write"],
        });
    });

    router.all("/mcp", async (req, res, next) => {
        const suppliedRequestId = req.header("x-request-id");
        const requestId = suppliedRequestId && /^[A-Za-z0-9_-]{1,100}$/.test(suppliedRequestId)
            ? suppliedRequestId
            : crypto.randomUUID();
        res.locals.mcpRequestId = requestId;
        res.set("X-Request-Id", requestId);
        const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        if (!token) {
            logger.info({ event: "mcp_authentication_failed", requestId, reason: "missing_bearer" });
            return void res.set("WWW-Authenticate", challenge()).status(401).json({ error: "unauthenticated" });
        }
        try {
            const agent = agentProjectAccess ? await verifyAgentAccessToken(token) : undefined;
            const verified = agent ?? verifyToken(token);
            if (!verified.scope.split(/\s+/).includes("outliner.read")) {
                logger.info({ event: "mcp_authentication_failed", requestId, reason: "insufficient_scope" });
                return void res.status(403).json({ error: "insufficient_scope" });
            }
            res.locals.mcpUid = verified.uid;
            res.locals.mcpActor = verified;
            res.locals.mcpAgent = agent;
        } catch {
            logger.info({ event: "mcp_authentication_failed", requestId, reason: "invalid_token" });
            return void res.set("WWW-Authenticate", `${challenge()}, error="invalid_token"`).status(401).json({
                error: "invalid_token",
            });
        }
        next();
    });

    router.post("/mcp", async (req, res) => {
        const uid = res.locals.mcpUid as string;
        const agent = res.locals.mcpAgent as AgentAuthorization | undefined;
        const authority = agent && agentProjectAccess
            ? new AgentProjectAuthority(agent, agentProjectAccess)
            : undefined;
        const requestId = res.locals.mcpRequestId as string;
        const grantedScopes = (res.locals.mcpActor as VerifiedOAuthAccessToken).scope.split(/\s+/);
        const requireWrite = () => {
            if (!grantedScopes.includes("outliner.write")) {
                throw new McpReadError(
                    "forbidden",
                    "The outliner.write scope is required",
                    undefined,
                    "outliner.write",
                );
            }
        };

        const mcp = new McpServer({ name: "outliner", version: "1.0.0" }, {
            capabilities: notificationEvents?.ready() ? { events: {} } as never : {},
        });
        const uidFingerprint = crypto.createHash("sha256").update(uid).digest("hex").slice(0, 12);
        if (notificationEvents?.ready()) {
            notificationEvents.register(mcp, res.locals.mcpActor, (tool, applied, outcome) =>
                recordMcpAudit({
                    requestId,
                    uidFingerprint,
                    tool,
                    applied,
                    outcome,
                    dryRun: false,
                    replayed: false,
                }));
        }
        /**
         * Every tool registered below, keyed by name, filled in as each
         * `tool(...)` call runs. Backs a `CallToolRequestSchema` handler
         * installed further down that replaces the MCP SDK's own dispatch
         * (`mcp.server.setRequestHandler(...)`, an intentionally public
         * extension point -- see `McpServer.server`'s doc comment) so the
         * write-scope check runs *before* any per-tool argument validation,
         * for every individual `tools/call` message the transport hands us
         * -- including each element of a JSON-RPC batch, which the SDK
         * unbatches and dispatches through this same per-message path.
         * Peeking at the raw HTTP request body instead (an earlier version
         * of this check) cannot see past that unbatching, so a batched
         * mutation call could slip past a body-level guard entirely (issue
         * #5257, REQ-002/REQ-008).
         */
        const toolRegistry = new Map<string, {
            requiresWrite: boolean;
            inputSchema: z.ZodObject;
            outputSchema: z.ZodType;
            callback: (args: unknown) => Promise<unknown>;
        }>();
        const buildAuditBase = (name: string, typedArgs: Record<string, unknown>) => ({
            requestId,
            uidFingerprint,
            tool: name,
            projectId: typeof typedArgs.projectId === "string" ? typedArgs.projectId : undefined,
            // create_table's entity is the Table it created, known only from
            // its result; an unsupported input field must never name one.
            entity: (name === "edit_item_text" || name === "move_item")
                ? (typeof typedArgs.itemId === "string" ? `item:${typedArgs.itemId}` : undefined)
                : ["create_item", "create_page", "create_table", "create_kanban"].includes(name)
                ? undefined
                : typeof typedArgs.kanbanId === "string"
                ? `kanban:${typedArgs.kanbanId}`
                : typeof typedArgs.relation === "string"
                ? typedArgs.relation
                : typeof typedArgs.ruleId === "string"
                ? `schedule:${typedArgs.ruleId}`
                : typeof typedArgs.gridId === "string"
                ? `grid:${typedArgs.gridId}`
                : typeof typedArgs.kanbanId === "string"
                ? `kanban:${typedArgs.kanbanId}`
                : typeof typedArgs.viewId === "string"
                ? `${typeof typedArgs.kind === "string" ? typedArgs.kind : "view"}:${typedArgs.viewId}`
                : typeof typedArgs.tableId === "string"
                ? `table:${typedArgs.tableId}`
                : undefined,
            operationId: typeof typedArgs.operationId === "string" ? typedArgs.operationId : undefined,
            dryRun: typedArgs.dryRun === true,
        });
        const tool = <Name extends OutlinerToolName, T extends z.ZodRawShape>(
            name: Name,
            description: string,
            shape: T,
            handler: (args: z.infer<z.ZodObject<T>>) => Promise<unknown> | unknown,
            options: {
                annotations?: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; };
                /** Mutation tools get every attempt recorded to the audit log. */
                mutating?: boolean;
                /** Reject unlisted argument fields instead of silently dropping them. */
                strict?: boolean;
                /** Authorize and project a successful result after recording its effect. */
                prepareDisclosure?: (result: unknown) => Promise<unknown>;
                /** Recheck access at disclosure, including when the handler throws. */
                authorizeDisclosure?: (args: z.infer<z.ZodObject<T>>) => Promise<void>;
            } = {},
        ) => {
            const outputSchema = agent && name === "get_notification_settings"
                ? agentSettingsOutputSchemas.get_notification_settings
                : agent && name === "update_notification_settings"
                ? agentSettingsOutputSchemas.update_notification_settings
                : toolOutputSchemas[name];
            const callback = (async (args: unknown) => {
                const typedArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
                const auditBase = buildAuditBase(name, typedArgs);
                const projectId = typeof typedArgs.projectId === "string" ? typedArgs.projectId : undefined;
                const protectedCall = authority && (projectId !== undefined || name === "resolve_url");
                const authorizeDisclosure = protectedCall
                    ? (resolvedProjectId?: string) => authority.authorize(projectId ?? resolvedProjectId)
                    : options.authorizeDisclosure
                    ? () => options.authorizeDisclosure!(args as z.infer<z.ZodObject<T>>)
                    : undefined;
                let resolvedProjectId: string | undefined;
                let lifecycle: KanbanResponseLifecycle | undefined;
                let establishedEffect: McpEffectError["effect"] | undefined;
                try {
                    if (protectedCall) await authority.authorize(projectId);
                    const result = await handler(args as z.infer<z.ZodObject<T>>);
                    lifecycle = result && typeof result === "object"
                        ? (result as { [KANBAN_RESPONSE_LIFECYCLE]?: KanbanResponseLifecycle; })[
                            KANBAN_RESPONSE_LIFECYCLE
                        ]
                        : undefined;
                    if (options.mutating && result && typeof result === "object") {
                        const fields = result as Record<string, unknown>;
                        // Retain effect truth separately from the result. If the
                        // final disclosure authorization fails, its sanitized
                        // forbidden response must not turn an acknowledged
                        // mutation (or no-op) into a false no-effect audit row.
                        establishedEffect = {
                            applied: typeof fields.applied === "boolean" ? fields.applied : null,
                            replayed: fields.replayed === true,
                            ...(agent && name === "update_notification_settings"
                                ? {
                                    priorRevision: String(fields.priorRevision),
                                    newRevision: String((fields.settings as { revision: number; }).revision),
                                }
                                : {}),
                            ...(protectedCall && typeof fields.revision === "string"
                                ? { newRevision: fields.revision }
                                : {}),
                            ...(name === "create_item" && typeof fields.itemId === "string"
                                ? { entity: `item:${fields.itemId}` }
                                : name === "create_page" && typeof fields.pageId === "string"
                                ? { entity: `page:${fields.pageId}` }
                                : typeof fields.kanbanId === "string"
                                ? { entity: `kanban:${fields.kanbanId}` }
                                : protectedCall && name === "create_table" && typeof fields.tableId === "string"
                                ? { entity: `table:${fields.tableId}`, creationOutcome: "created" as const }
                                : protectedCall && name === "create_grid" && typeof fields.gridId === "string"
                                ? { entity: `grid:${fields.gridId}` }
                                : {}),
                        };
                    }
                    if (name === "resolve_url" && result && typeof result === "object" && "projectId" in result) {
                        if (typeof result.projectId === "string") resolvedProjectId = result.projectId;
                    }
                    if (!options.prepareDisclosure) await authorizeDisclosure?.(resolvedProjectId);
                    const disclosed = options.prepareDisclosure ? await options.prepareDisclosure(result) : result;
                    const validated = outputSchema.parse(disclosed) as z.infer<typeof z.json>;
                    lifecycle?.disclosureSucceeded();
                    if (options.mutating) {
                        const fields = result && typeof result === "object"
                            ? result as Record<string, unknown>
                            : {};
                        recordMcpAudit({
                            ...auditBase,
                            entity: name === "create_item" && typeof fields.itemId === "string"
                                ? `item:${fields.itemId}`
                                : name === "create_grid" && typeof fields.gridId === "string"
                                ? `grid:${fields.gridId}`
                                : name === "create_page" && typeof fields.pageId === "string"
                                ? `page:${fields.pageId}`
                                : name === "create_table" && typeof fields.tableId === "string"
                                ? `table:${fields.tableId}`
                                : name === "create_kanban" && typeof fields.kanbanId === "string"
                                ? `kanban:${fields.kanbanId}`
                                : auditBase.entity,
                            ...(name === "create_table" && fields.applied === true
                                ? { creationOutcome: "created" as const }
                                : {}),
                            outcome: "success",
                            priorRevision: establishedEffect?.priorRevision ?? (typeof fields.priorRevision === "string"
                                ? fields.priorRevision
                                : typeof fields.priorPresentationRevision === "string"
                                ? fields.priorPresentationRevision
                                : undefined),
                            newRevision: establishedEffect?.newRevision ?? (typeof fields.revision === "string"
                                ? fields.revision
                                : typeof fields.presentationRevision === "string"
                                ? fields.presentationRevision
                                : undefined),
                            applied: fields.applied !== false,
                            replayed: fields.replayed === true,
                        });
                    }
                    return response(validated);
                } catch (caught) {
                    await lifecycle?.disclosureFailed();
                    const effect = caught instanceof McpEffectError ? caught.effect : establishedEffect;
                    // A handler can throw only after its own awaited room
                    // cleanup. Recheck at this final boundary as well so a
                    // source-specific error cannot disclose existence after
                    // access was revoked during that cleanup.
                    let error = caught;
                    if (authorizeDisclosure) {
                        try {
                            await authorizeDisclosure(resolvedProjectId);
                            if (protectedCall && name === "resolve_url") {
                                error = new McpReadError("not_found", "Accessible project or item not found");
                            }
                        } catch {
                            const message =
                                !protectedCall && (options.prepareDisclosure || name === "get_notification_status"
                                        || name === "get_notification_delivery_status")
                                    ? "Authority is unavailable"
                                    : "Project is inaccessible";
                            error = effect
                                ? new McpEffectError("forbidden", message, {}, effect)
                                : new McpReadError("forbidden", message);
                        }
                    }
                    if (error instanceof McpReadError) {
                        logger.info({
                            event: "mcp_resolution_failed",
                            requestId,
                            uidFingerprint,
                            code: error.code,
                            requiredScope: error.requiredScope,
                            ...safeLogDiagnostics(error.debug),
                        }, error.message);
                        if (options.mutating) {
                            // An error can still follow a known (or explicitly
                            // unknown) effect; the audit keeps that effect.
                            recordMcpAudit({
                                ...auditBase,
                                outcome: error.code,
                                applied: false,
                                replayed: false,
                                ...(effect ?? {}),
                            });
                        }
                        const meta = error.requiredScope
                            ? insufficientScopeMeta(error.message, error.requiredScope)
                            : undefined;
                        return errorResponse(error.message, error.code, { requestId, ...error.debug }, meta);
                    }
                    logger.error({
                        event: "mcp_internal_error",
                        requestId,
                        uidFingerprint,
                        tool: name,
                    }, error instanceof Error ? error.message : String(error));
                    if (options.mutating) {
                        recordMcpAudit({
                            ...auditBase,
                            outcome: "internal_failure",
                            applied: false,
                            replayed: false,
                            ...(effect ?? {}),
                        });
                    }
                    if (name === "move_item" && effect) {
                        return errorResponse("Move response unavailable", "internal_failure", {
                            requestId,
                            applied: effect.applied,
                            replayed: effect.replayed,
                            itemId: typedArgs.itemId,
                        });
                    }
                    if (name === "create_page" && effect?.applied) {
                        return errorResponse("Page created but response unavailable", "internal_failure", {
                            requestId,
                            applied: true,
                            replayed: effect.replayed,
                            pageId: effect.entity?.slice("page:".length),
                        });
                    }
                    // Never forward an unexpected internal exception's message to the
                    // client: it may reveal implementation detail. It is fully logged
                    // above (mcp_internal_error) for server-side diagnosis.
                    return errorResponse("Internal error", "internal_failure", { requestId });
                }
            }) as (args: unknown) => Promise<unknown>;
            const inputSchema = options.strict ? z.strictObject(shape) : z.object(shape);
            toolRegistry.set(name, { requiresWrite: !!options.mutating, inputSchema, outputSchema, callback });
            return mcp.registerTool(
                name,
                {
                    description,
                    inputSchema,
                    outputSchema,
                    annotations: options.annotations ?? readOnly,
                    _meta: securitySchemesMeta(!!options.mutating),
                },
                callback as never,
            );
        };
        if (notificationEvents) {
            tool("get_notification_delivery_status",
                "Read your account callback lease and latest process-local attempt category.", {},
                async () => notificationEvents.status(agent?.agentGrant.ownerUid ?? uid), {
                strict: true,
                authorizeDisclosure: authority ? () => authority.authorize() : undefined,
            });
        }
        if (notificationSettings) {
            const settingsCall = async <T>(operation: () => T | Promise<T>): Promise<T> => {
                try {
                    return await operation();
                } catch (error) {
                    if (error instanceof NotificationSettingsStoreError) {
                        throw new McpReadError(error.code, error.message);
                    }
                    if (error instanceof McpReadError) {
                        if (agent) throw new McpReadError(error.code, "Notification settings operation failed");
                        throw error;
                    }
                    if (error instanceof NotificationSettingsValidationError) {
                        throw new McpReadError("invalid_argument",
                            agent ? "Invalid notification settings" : error.message);
                    }
                    throw new McpReadError("internal_failure", "Notification settings operation failed");
                }
            };
            const ownerUid = agent?.agentGrant.ownerUid ?? uid;
            const guard = authority ? () => authority.authorize() : undefined;
            type Settings = ReturnType<NotificationSettingsService["get"]>;
            const redact = async (settings: Settings) => {
                const allowed = await authority!.accessibleProjects(settings.rules.map(rule => rule.target.projectId));
                return {
                    revision: settings.revision,
                    rules: settings.rules.map(rule =>
                        allowed.has(rule.target.projectId) ? rule : {
                            ruleId: rule.ruleId,
                            enabled: rule.enabled,
                            channels: rule.channels,
                        }
                    ),
                };
            };
            tool("get_notification_settings", "Read the authenticated owner's notification settings.", {},
                () => settingsCall(() => notificationSettings.get(ownerUid)), {
                strict: true,
                authorizeDisclosure: guard,
                prepareDisclosure: authority ? result => redact(result as Settings) : undefined,
            });
            tool("get_notification_status",
                "Read the authenticated owner's transient view-observation status; this is not delivery evidence.", {},
                () => settingsCall(() => notificationSettings.getObservationStatus(ownerUid)), {
                strict: true,
                authorizeDisclosure: guard,
            });
            tool("update_notification_settings", agent
                ? "Atomically change owner notification settings. Omit target on an existing rule to retain it."
                : "Atomically change the authenticated owner's notification settings.", {
                expectedRevision: z.number().int().nonnegative(),
                upsert: z.array(z.unknown()),
                removeRuleIds: z.array(z.string()),
            }, args => settingsCall(() =>
                notificationSettings.update(ownerUid, args, authority && {
                    uid,
                    authorizeSelection: async projects => {
                        const allowed = await authority.accessibleProjects(projects);
                        if (projects.some(project => !allowed.has(project))) {
                            throw new McpReadError("forbidden", "Notification target is inaccessible");
                        }
                    },
                })
            ), {
                strict: true,
                mutating: true,
                authorizeDisclosure: guard,
                prepareDisclosure: authority
                    ? async result => {
                        const outcome = result as Awaited<ReturnType<NotificationSettingsService["update"]>>;
                        return { ...outcome, settings: await redact(outcome.settings) };
                    }
                    : undefined,
            });
            tool("list_notification_targets", "List supported notification targets in one authorized project.", {
                projectId: z.string(),
                limit: z.number().int().min(1).max(100),
                cursor: z.string().optional(),
            }, args => settingsCall(() => notificationSettings.listTargets(uid, args)), { strict: true });
        }
        tool(
            "resolve_url",
            "Resolve a supported Outliner URL into stable IDs.",
            { url: z.string() },
            args => service.resolveUrl(uid, args.url),
        );
        const outlineId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
        if (pages) {
            tool("edit_item_text",
                "Edit ordinary page body text by public item ID. Match unique, disjoint literals against one current snapshot. "
                    + "Return one line. Preview with dryRun. Retry identical operations within five minutes in the same process.",
                {
                    projectId: outlineId,
                    itemId: outlineId,
                    edits: z.array(z.strictObject({ oldText: z.string(), newText: z.string() })).min(1).max(100),
                    operationId: z.string().max(200).regex(/\S/),
                    dryRun: z.boolean().optional(),
                }, args => pages.edit(uid, args), {
                strict: true,
                mutating: true,
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                authorizeDisclosure: args => pages.authorize(uid, args.projectId),
            });
            const destination = z.strictObject({
                parentId: outlineId,
                position: z.discriminatedUnion("kind", [
                    z.strictObject({ kind: z.literal("first") }),
                    z.strictObject({ kind: z.literal("last") }),
                    z.strictObject({ kind: z.literal("before"), itemId: outlineId }),
                    z.strictObject({ kind: z.literal("after"), itemId: outlineId }),
                ]),
            });
            tool("move_item",
                "Move a whole subtree within this project by public ID (32 KiB JSON limit). "
                    + "expectedParentId checks current parentage only. Choose first/last or before/after a current direct child of destination.parentId. "
                    + "Exact placement is a no-op. Dry runs reserve nothing. Identical operation IDs replay for five minutes after settlement in this process. "
                    + "Native YTree conflict resolution can supersede placement after concurrent or offline moves.", {
                projectId: outlineId,
                itemId: outlineId,
                expectedParentId: outlineId,
                destination,
                operationId: z.string().max(200).regex(/\S/),
                dryRun: z.boolean().optional(),
            }, args => pages.create(uid, args), {
                strict: true,
                mutating: true,
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                authorizeDisclosure: args => pages.authorize(uid, args.projectId),
            });
            tool("create_item",
                "Insert one exact Text line (empty allowed, no CR/LF or malformed UTF-16, 32 KiB JSON limit). "
                    + "Use public node IDs from list_pages/list_children. Follow the Text parent within the project. "
                    + "Choose first/last or before/after a current direct child by itemId. Moved anchors fail. "
                    + "Roll up [ ] and [x] prefixes through the page title while checkbox parents have checkbox children. Check only if all such children are checked. "
                    + "Dry runs reserve nothing. Identical retries replay for five minutes after settlement in this process only, never across restart.",
                {
                    projectId: outlineId,
                    destination,
                    text: z.string(),
                    operationId: z.string().max(200).regex(/\S/),
                    dryRun: z.boolean().optional(),
                }, args => pages.create(uid, args), {
                strict: true,
                mutating: true,
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                authorizeDisclosure: args => pages.authorize(uid, args.projectId),
            });
            tool("create_page",
                "Append an empty top-level Text page. Reject malformed UTF-16, CR, LF and '/'. "
                    + "Trim the title and reject blank or exactly '-', '.' or '..'. "
                    + "Compare trimmed lowercase literal and once URI-decoded titles (invalid escapes literal only). "
                    + "Any overlap refuses with validation_failed/page_title_conflict without suffixing or reuse. "
                    + "Dry runs reserve nothing. Retry identical input with the same operationId for five minutes after settlement "
                    + "in this process only. Replay expires and cannot survive restart. After uncertainty inspect returned IDs "
                    + "and current state before choosing a new operationId.", {
                projectId: outlineId,
                title: z.string(),
                operationId: z.string().min(1).max(200).regex(/\S/),
                dryRun: z.boolean().optional(),
            }, args => pages.create(uid, args), {
                strict: true,
                mutating: true,
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                authorizeDisclosure: args => pages.authorize(uid, args.projectId),
            });
        }
        const listing = {
            projectId: outlineId,
            limit: z.number().int().min(1).max(500).default(100),
            cursor: z.string().min(1).max(1024).optional(),
        };
        const continuation =
            " Follow nextCursor in current order. Restart without a cursor for a full current listing.";
        tool("list_pages",
            "Discover page IDs for semantic edits. query_sql over outline_items omits undated text." + continuation,
            listing, args => service.listOutline(uid, args.projectId, undefined, args.limit, args.cursor), {
            strict: true,
        });
        tool("list_children",
            "List direct children by page or item ID. Use edit_item_text for ordinary page text. Grid, Table, Calendar, Diagram and Kanban IDs reference objects."
                + continuation, { ...listing, parentId: outlineId },
            args => service.listOutline(uid, args.projectId, args.parentId, args.limit, args.cursor), { strict: true });
        tool(
            "get_item",
            "Inspect a placement by id from list_pages or list_children and check its revision before semantic edits.",
            { projectId: z.string(), itemId: outlineId },
            args => service.getItem(uid, args.projectId, args.itemId),
        );
        tool("get_subtree",
            "Discover ordered descendant IDs for edits. Expand truncated branches with list_children using the parent node id.",
            {
                projectId: z.string(),
                itemId: outlineId,
                depth: z.number().int().optional(),
                limit: z.number().int().optional(),
            }, args => service.getSubtree(uid, args.projectId, args.itemId, args.depth, args.limit));
        tool(
            "get_ancestors",
            "Read ancestors in root-to-target order.",
            { projectId: z.string(), itemId: outlineId },
            args => service.getAncestors(uid, args.projectId, args.itemId),
        );
        tool("search_items", "Search text nodes within one authorized project.", {
            projectId: z.string(),
            query: z.string(),
            limit: z.number().int().optional(),
        }, args => service.searchItems(uid, args.projectId, args.query, args.limit));
        if (kanbanService) {
            tool(
                "list_kanbans",
                "List current Kanban definitions without executing their queries.",
                {
                    projectId: z.string(),
                    limit: z.number().int().min(1).max(500).optional(),
                    cursor: z.string().optional(),
                },
                args => kanbanService.list(uid, args.projectId, args.limit, args.cursor),
                {
                    strict: true,
                    authorizeDisclosure: args => kanbanService.authorizeDisclosure(uid, args.projectId),
                },
            );
            tool(
                "get_kanban",
                "Inspect exact saved Kanban settings and placements.",
                {
                    projectId: z.string(),
                    kanbanId: z.string(),
                    placementOffset: z.number().int().nonnegative().optional(),
                    placementLimit: z.number().int().min(1).max(500).optional(),
                },
                args =>
                    kanbanService.get(uid, args.projectId, args.kanbanId, args.placementOffset, args.placementLimit),
                {
                    strict: true,
                    authorizeDisclosure: args => kanbanService.authorizeDisclosure(uid, args.projectId),
                },
            );
            tool(
                "query_kanban",
                "Read a current bounded Kanban projection.",
                {
                    projectId: z.string(),
                    kanbanId: z.string(),
                    cardOffset: z.number().int().nonnegative().optional(),
                    maxCards: z.number().int().min(1).max(500).optional(),
                },
                args => kanbanService.query(uid, args.projectId, args.kanbanId, args.cardOffset, args.maxCards),
                {
                    strict: true,
                    authorizeDisclosure: args => kanbanService.authorizeDisclosure(uid, args.projectId),
                },
            );
        }
        if (kanbanMutations) {
            const sourceRef = z.strictObject({
                kind: z.enum(["table", "system"]),
                id: z.string(),
                sqlName: z.string(),
                rowId: z.string(),
            });
            const common = {
                projectId: z.string(),
                kanbanId: z.string(),
                sourceRef,
                observationToken: z.string(),
                operationId: z.string().min(1).max(200).refine(value => value.trim().length > 0),
                dryRun: z.boolean().optional(),
            };
            tool(
                "update_kanban_card",
                "Update one displayed Kanban card field through its guarded physical source record.",
                { ...common, outputField: z.string().min(1).refine(value => value.trim().length > 0), value: z.json() },
                args => kanbanMutations.update(uid, args),
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                    strict: true,
                    authorizeDisclosure: args => kanbanMutations.authorizeDisclosure(uid, args.projectId),
                },
            );
            tool(
                "move_kanban_card",
                "Move one Kanban card by updating its guarded grouping source field to an exact eligible lane.",
                { ...common, destination: z.string().nullable() },
                args => kanbanMutations.move(uid, args),
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                    strict: true,
                    authorizeDisclosure: args => kanbanMutations.authorizeDisclosure(uid, args.projectId),
                },
            );
        }
        tool(
            "get_grid",
            "Inspect Grid configuration and current SELECT source diagnostics.",
            {
                projectId: z.string(),
                gridId: z.string(),
            },
            args =>
                relationService
                    ? relationService.inspectGrid(uid, args.projectId, args.gridId)
                    : service.getGrid(uid, args.projectId, args.gridId),
        );
        tool("get_calendar", "Read lightweight Calendar metadata without materializing entries.", {
            projectId: z.string(),
            calendarId: z.string(),
        }, args => service.getCalendar(uid, args.projectId, args.calendarId));
        if (scheduleService) {
            tool(
                "list_schedules",
                "List bounded project Schedule rules, optionally filtered by a referenced Table.",
                {
                    projectId: z.string(),
                    tableId: z.string().optional(),
                    referenceKind: z.enum(["write-target", "sql-reference", "any"]).optional(),
                    limit: z.number().int().optional(),
                    cursor: z.string().optional(),
                },
                args =>
                    scheduleService.listSchedules(
                        uid,
                        args.projectId,
                        args.tableId,
                        args.referenceKind,
                        args.limit,
                        args.cursor,
                    ),
            );
            tool(
                "get_schedule",
                "Read one Schedule definition, validation, dependencies, occurrences, and execution status.",
                {
                    projectId: z.string(),
                    ruleId: z.string(),
                },
                args => scheduleService.getSchedule(uid, args.projectId, args.ruleId),
            );
            const scheduleCandidate = z.object({
                targetTableId: z.string(),
                sql: z.string(),
                rrule: z.string(),
                dtstart: z.string(),
                timezone: z.string(),
                enabled: z.boolean().optional(),
                catchUp: z.boolean().optional(),
            });
            tool(
                "validate_schedule_rule",
                "Preview Schedule validation without modifying live state.",
                {
                    projectId: z.string(),
                    ruleId: z.string().optional(),
                    candidate: scheduleCandidate,
                    occurrence: z.string().optional(),
                    resultLimit: z.number().int().optional(),
                },
                args =>
                    scheduleService.validate(
                        uid,
                        args.projectId,
                        args.candidate,
                        args.ruleId,
                        args.occurrence,
                        args.resultLimit,
                    ),
            );
            tool(
                "update_schedule_rule",
                "Atomically update an explicitly selected Schedule definition after validation.",
                {
                    projectId: z.string(),
                    ruleId: z.string(),
                    changes: z.object({
                        name: z.string().optional(),
                        targetTableId: z.string().optional(),
                        sql: z.string().optional(),
                        rrule: z.string().optional(),
                        dtstart: z.string().optional(),
                        timezone: z.string().optional(),
                        enabled: z.boolean().optional(),
                        catchUp: z.boolean().optional(),
                    }),
                    expectedRevision: z.string(),
                    dryRun: z.boolean().optional(),
                    operationId: z.string().min(1).max(200).optional(),
                },
                args => {
                    requireWrite();
                    return scheduleService.update(
                        uid,
                        args.projectId,
                        args.ruleId,
                        args.changes,
                        args.expectedRevision,
                        args.dryRun,
                        args.operationId,
                    );
                },
                { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }, mutating: true },
            );
            tool(
                "update_table_schedule_sql",
                "Replace only the SQL of the Schedule that writes to a Table, identified by tableId, without "
                    + "touching the Table's title, schema, query configuration, schedule cadence, or any other "
                    + "schedule property. Fails explicitly if the Table has no schedule or more than one "
                    + "candidate schedule (use update_schedule_rule with an explicit ruleId in that case).",
                {
                    projectId: z.string(),
                    tableId: z.string(),
                    sql: z.string(),
                    expectedRevision: z.string(),
                    operationId: z.string().min(1).max(200).optional(),
                    dryRun: z.boolean().optional(),
                },
                args => {
                    requireWrite();
                    return scheduleService.updateTableScheduleSql(
                        uid,
                        args.projectId,
                        args.tableId,
                        args.sql,
                        args.expectedRevision,
                        args.dryRun,
                        args.operationId,
                    );
                },
                { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }, mutating: true },
            );
        }
        if (relationService) {
            tool("get_table", "Inspect bounded Table metadata, schema, and stable-id records.", {
                projectId: z.string(),
                tableId: z.string(),
                includeRecords: z.boolean().optional(),
                recordLimit: z.number().int().optional(),
                cursor: z.string().optional(),
            }, args =>
                relationService.getTable(
                    uid,
                    args.projectId,
                    args.tableId,
                    args.includeRecords,
                    args.recordLimit,
                    args.cursor,
                ));
            tool("trace_grid", "Inspect a bounded Grid query and its structured render provenance.", {
                projectId: z.string(),
                gridId: z.string(),
                maxRows: z.number().int().optional(),
            }, args => relationService.traceGrid(uid, args.projectId, args.gridId, args.maxRows));
            tool("validate_table_schema", "Dry-run a Table schema migration without changing project state.", {
                projectId: z.string(),
                tableId: z.string(),
                schemaSql: z.string(),
            }, args => relationService.validateTableSchema(uid, args.projectId, args.tableId, args.schemaSql));
            tool(
                "validate_grid_query",
                "Dry-run a Grid SELECT without changing its saved query or project state.",
                {
                    projectId: z.string(),
                    gridId: z.string(),
                    query: z.string(),
                    resultLimit: z.number().int().optional(),
                },
                args =>
                    relationService.validateGridQuery(uid, args.projectId, args.gridId, args.query, args.resultLimit),
            );
            tool("list_relations", "List SQL-visible relations in an authorized project.", {
                projectId: z.string(),
            }, args => relationService.listRelations(uid, args.projectId));
            tool("get_relation_schema", "Describe a relation's columns and write capabilities.", {
                projectId: z.string(),
                relation: z.string(),
            }, args => relationService.getRelationSchema(uid, args.projectId, args.relation));
            tool("query_sql", "Run one bounded, read-only SELECT over project relations.", {
                projectId: z.string(),
                sql: z.string(),
                maxRows: z.number().int().optional(),
            }, args => relationService.querySql(uid, args.projectId, args.sql, args.maxRows));
            const write = z.discriminatedUnion("op", [
                z.object({
                    op: z.literal("UPDATE"),
                    rowId: z.string(),
                    column: z.string(),
                    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
                }),
                z.object({
                    op: z.literal("INSERT"),
                    values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
                    destination: z.object({ parentKey: z.string() }).optional(),
                }),
                z.object({
                    op: z.literal("DELETE"),
                    rowId: z.string(),
                    disposition: z.enum(["delete-source", "clear-projected-field"]).optional(),
                }),
            ]);
            // Every mutation tool shares the same optimistic-concurrency
            // precondition (issue #5208): expectedRevision rejects a write
            // whose target changed since the caller last read it,
            // operationId makes a retried call idempotent, and dryRun
            // validates + checks the precondition without persisting.
            const precondition = {
                expectedRevision: z.string().optional(),
                operationId: z.string().min(1).max(200).optional(),
                dryRun: z.boolean().optional(),
            };
            tool(
                "write_relation",
                "Apply a structured mutation through the relation's Yjs write path.",
                {
                    projectId: z.string(),
                    relation: z.string(),
                    write,
                    ...precondition,
                },
                args => {
                    requireWrite();
                    return relationService.writeRelation(uid, args.projectId, args.relation, args.write, {
                        expectedRevision: args.expectedRevision,
                        operationId: args.operationId,
                        dryRun: args.dryRun,
                    });
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
                    mutating: true,
                },
            );
            tool(
                "create_grid",
                "Create a validated Grid defined by its SELECT and append its placement to a Page. Retry the same logical creation with the same operationId; use a new ID for different input. Dry runs do not consume the ID.",
                {
                    projectId: z.string(),
                    insertTargetTableId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
                    pageId: z.string(),
                    query: z.string().refine(value => value.trim().length > 0),
                    name: z.string().optional(),
                    operationId: z.string().max(200).refine(value => value.trim().length > 0),
                    dryRun: z.boolean().optional(),
                },
                args => {
                    requireWrite();
                    return relationService.createGrid(uid, args.projectId, args);
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                    mutating: true,
                },
            );
            if (tableCreation) {
                tool(
                    "create_table",
                    "Create one standalone, empty Table from a display name and a single CREATE TABLE "
                        + "declaration (at most 16384 UTF-8 bytes). It creates no records, Grid, or placement: use "
                        + "write_relation with the Table identity, or create_grid with a SELECT using its sqlName. The SQL name "
                        + "is resolved from the declaration and must not be used by another Table in the project. "
                        + "Retry a lost or failed response with the same operationId; use a new operationId for "
                        + "different creation input. Results are retained for replay for five minutes after the "
                        + "creation settles, in this server process only: there is no guarantee across a restart "
                        + "or after expiry, so this is not unlimited exactly-once execution. A replay returns the "
                        + "original creation, not current Table state. dryRun: true validates without creating, "
                        + "reserving, or consuming the operationId. An internal_failure with creationOutcome "
                        + '"unknown" means the Table may exist: inspect tableId with get_table instead of '
                        + "creating again.",
                    {
                        projectId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
                        name: z.string(),
                        schemaSql: z.string().refine(value => value.trim().length > 0).describe(
                            "One CREATE TABLE declaration, at most 16384 UTF-8 bytes",
                        ),
                        operationId: z.string().min(1).max(200).refine(value => value.trim().length > 0),
                        dryRun: z.boolean().optional(),
                    },
                    args => {
                        requireWrite();
                        return tableCreation.create(uid, args);
                    },
                    {
                        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                        mutating: true,
                        strict: true,
                    },
                );
            }
            tool(
                "update_grid_query",
                "Validate and safely update a Grid's saved read-only SELECT query.",
                {
                    projectId: z.string(),
                    gridId: z.string(),
                    query: z.string(),
                    expectedRevision: z.string(),
                    operationId: z.string().min(1).max(200).optional(),
                    dryRun: z.boolean().optional(),
                },
                args => {
                    requireWrite();
                    return relationService.updateGridQuery(uid, args.projectId, args.gridId, args.query, {
                        expectedRevision: args.expectedRevision,
                        operationId: args.operationId,
                        dryRun: args.dryRun,
                    });
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                    mutating: true,
                },
            );
            tool(
                "set_view_query",
                "Set a Grid or Calendar's saved read-only SELECT.",
                {
                    projectId: z.string(),
                    kind: z.enum(["grid", "calendar"]),
                    viewId: z.string(),
                    query: z.string(),
                    ...precondition,
                },
                args => {
                    requireWrite();
                    return relationService.setViewQuery(uid, args.projectId, args.kind, args.viewId, args.query, {
                        expectedRevision: args.expectedRevision,
                        operationId: args.operationId,
                        dryRun: args.dryRun,
                    });
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                    mutating: true,
                },
            );
            tool(
                "update_table_schema",
                "Migrate a Table's schema through the same dry-run validator as validate_table_schema. "
                    + "A migration that removes or retypes a column is destructive and is rejected with "
                    + "destructive_confirmation_required unless the call also sets acknowledgeDestructive: true; "
                    + "a dryRun call always reports the diff without needing it.",
                {
                    projectId: z.string(),
                    tableId: z.string(),
                    schemaSql: z.string(),
                    expectedRevision: z.string(),
                    acknowledgeDestructive: z.boolean().optional(),
                    operationId: z.string().min(1).max(200).optional(),
                    dryRun: z.boolean().optional(),
                },
                args => {
                    requireWrite();
                    return relationService.updateTableSchema(uid, args.projectId, args.tableId, args.schemaSql, {
                        expectedRevision: args.expectedRevision,
                        acknowledgeDestructive: args.acknowledgeDestructive,
                        operationId: args.operationId,
                        dryRun: args.dryRun,
                    });
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                },
            );
            tool(
                "update_table_records",
                "Update Table records by stable record ID in one atomic, all-or-nothing batch — never by "
                    + "displayed row index, and never creating a new record. Useful for populating a new ordering "
                    + "column across a bounded set of records, but rewriting values here does not change Grid "
                    + "display order; update the Grid's saved query (set_view_query/update_grid_query) for that.",
                {
                    projectId: z.string(),
                    tableId: z.string(),
                    expectedRevision: z.string(),
                    changes: z.array(z.object({
                        recordId: z.string(),
                        values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
                    })).min(1).max(100),
                    operationId: z.string().min(1).max(200).optional(),
                    dryRun: z.boolean().optional(),
                },
                args => {
                    requireWrite();
                    return relationService.updateTableRecords(uid, args.projectId, args.tableId, args.changes, {
                        expectedRevision: args.expectedRevision,
                        operationId: args.operationId,
                        dryRun: args.dryRun,
                    });
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                },
            );
        }
        if (kanbanLifecycle) {
            const common = {
                projectId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
                kanbanId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
                observationToken: z.string().min(1),
                operationId: z.string().min(1).max(200).refine(value => value.trim().length > 0),
                dryRun: z.boolean().optional(),
            };
            tool("place_kanban", "Append a reference to an existing Kanban to a Page or Layout.", {
                ...common,
                destination: z.strictObject({ pageId: z.string(), layoutId: z.string().optional() }),
                columnSpan: z.number().int().min(1).max(12).optional(),
            }, args => {
                requireWrite();
                return kanbanLifecycle.place(uid, args);
            }, {
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                mutating: true,
                strict: true,
            });
            tool("remove_kanban_placement", "Remove one observed Kanban placement without deleting its definition.", {
                ...common,
                placementId: z.string().min(1),
            }, args => {
                requireWrite();
                return kanbanLifecycle.remove(uid, args);
            }, {
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                mutating: true,
                strict: true,
            });
            tool(
                "delete_kanban",
                "Delete an observed Kanban definition and all placements currently bound to it.",
                common,
                args => {
                    requireWrite();
                    return kanbanLifecycle.delete(uid, args);
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                    strict: true,
                },
            );
        }
        if (gridPresentationTool) {
            tool(
                "update_grid_presentation",
                "Update a Grid's saved presentation (display name, stored column order, per-column label/type/visibility "
                    + "keyed by exact SQL result name, add-row button, delete confirmation) without changing source "
                    + "data, SQL query or placements. Read the current presentationRevision from get_grid "
                    + "and pass it as expectedPresentationRevision. Retry a lost or failed response with the same "
                    + "operationId; use a new operationId for different input. Results are retained for replay for five "
                    + "minutes after the update settles, in this server process only: there is no guarantee across a "
                    + "restart or after expiry, so this is not unlimited exactly-once execution. A replay returns the "
                    + "original outcome, not current Grid state. dryRun: true previews without persisting, reserving, "
                    + "or consuming the operationId. An internal_failure with applied null means the update may have "
                    + "happened: re-read with get_grid instead of retrying with a new operationId.",
                {
                    projectId: z.string(),
                    gridId: z.string(),
                    expectedPresentationRevision: z.string(),
                    changes: z.looseObject({}),
                    operationId: z.string().min(1).max(200).refine(value => value.trim().length > 0),
                    dryRun: z.boolean().optional(),
                },
                args => {
                    requireWrite();
                    return gridPresentationTool.update(uid, {
                        projectId: args.projectId,
                        gridId: args.gridId,
                        expectedPresentationRevision: args.expectedPresentationRevision,
                        changes: args.changes,
                        operationId: args.operationId,
                        dryRun: args.dryRun,
                    });
                },
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                    strict: true,
                },
            );
        }
        if (kanbanDefinitionTools) {
            const settingShape = {
                name: z.string().optional(),
                query: z.string().optional(),
                groupField: z.string().optional(),
                titleField: z.string().optional(),
                detailFields: z.array(z.string()).optional(),
                laneOrder: z.array(z.union([z.string(), z.null()])).optional(),
            };
            tool(
                "create_kanban",
                "Create an independent Kanban definition without records, placement, or SQL execution.",
                {
                    projectId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
                    settings: z.strictObject(settingShape).optional(),
                    operationId: z.string().min(1).max(200).refine(value => value.trim().length > 0),
                    dryRun: z.boolean().optional(),
                },
                args => kanbanDefinitionTools.create(uid, args),
                {
                    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
                    mutating: true,
                    strict: true,
                    authorizeDisclosure: args => kanbanDefinitionTools.authorizeDisclosure(uid, args.projectId),
                },
            );
            tool(
                "update_kanban",
                "Update explicitly supplied Kanban settings using an observationToken from get_kanban.",
                {
                    projectId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
                    kanbanId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
                    observationToken: z.string().min(1),
                    changes: z.strictObject(settingShape),
                    operationId: z.string().min(1).max(200).refine(value => value.trim().length > 0),
                    dryRun: z.boolean().optional(),
                },
                args => kanbanDefinitionTools.update(uid, args),
                {
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    mutating: true,
                    strict: true,
                    authorizeDisclosure: args => kanbanDefinitionTools.authorizeDisclosure(uid, args.projectId),
                },
            );
        }

        // Replace the MCP SDK's own `tools/call` dispatch (installed by
        // `mcp.registerTool()` via `McpServer.setToolRequestHandlers()`)
        // with our own: `mcp.server` is a documented public extension point
        // ("useful for advanced operations"), and `setRequestHandler`
        // explicitly supports replacing a handler already set for a method.
        // The SDK's default dispatch runs zod argument validation before
        // ever calling a tool's own handler -- where `requireWrite()`
        // normally lives -- so a schema-invalid mutation call from a
        // read-only-scoped caller would otherwise get a generic
        // input-validation error with no insufficient_scope challenge at
        // all (issue #5257, REQ-002). Checking the scope here instead, ahead
        // of argument-shape validation, guarantees the challenge regardless
        // of whether `arguments` happens to be well-formed. This handler is
        // invoked once per individual JSON-RPC request message, including
        // each element of a batch the transport unbatches beforehand, so a
        // batched mutation call gets exactly the same guard as a singleton
        // one, and every other message in the same batch is unaffected
        // (REQ-008).
        mcp.server.setRequestHandler(
            "tools/call",
            (async (request: { params: { name: string; arguments?: unknown; }; }) => {
                const { name, arguments: args } = request.params;
                const entry = toolRegistry.get(name);
                if (!entry) {
                    return { content: [{ type: "text" as const, text: `Tool ${name} not found` }], isError: true };
                }
                const typedArgs = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
                if (entry.requiresWrite && !grantedScopes.includes("outliner.write")) {
                    const message = "The outliner.write scope is required";
                    recordMcpAudit({
                        ...buildAuditBase(name, typedArgs),
                        outcome: "forbidden",
                        applied: false,
                        replayed: false,
                    });
                    logger.info({
                        event: "mcp_resolution_failed",
                        requestId,
                        uidFingerprint,
                        code: "forbidden",
                        requiredScope: "outliner.write",
                    }, message);
                    return errorResponse(
                        message,
                        "forbidden",
                        { requestId },
                        insufficientScopeMeta(message, "outliner.write"),
                    );
                }
                if (
                    (name === "edit_item_text" || name === "move_item")
                    && Buffer.byteLength(JSON.stringify(typedArgs)) > 32768
                ) {
                    recordMcpAudit({
                        ...buildAuditBase(name, typedArgs),
                        outcome: "size_limit",
                        applied: false,
                        replayed: false,
                    });
                    return errorResponse("Edit arguments exceed 32 KiB", "size_limit", { requestId });
                }
                const parsed = entry.inputSchema.safeParse(typedArgs);
                if (!parsed.success) {
                    if (name === "list_pages" || name === "list_children") {
                        return errorResponse(`Invalid ${name} arguments`, "invalid_argument", { requestId });
                    }
                    if (
                        name === "edit_item_text" || name === "move_item" || name === "create_item"
                        || name === "create_page"
                        || name === "create_grid"
                        || name === "create_table"
                        || name === "update_grid_presentation"
                        || name === "create_kanban" || name === "update_kanban"
                    ) {
                        recordMcpAudit({
                            ...buildAuditBase(name, typedArgs),
                            outcome: "invalid_argument",
                            applied: false,
                            replayed: false,
                        });
                        return errorResponse(`Invalid ${name} arguments`, "invalid_argument", {
                            requestId,
                            // Field paths only; never the rejected values.
                            ...(name === "create_table" || name === "update_grid_presentation"
                                ? { fields: [...new Set(parsed.error.issues.flatMap(issueFields))] }
                                : {}),
                        });
                    }
                    return {
                        content: [{
                            type: "text" as const,
                            text: `Invalid arguments for tool ${name}: ${parsed.error.message}`,
                        }],
                        isError: true,
                    };
                }
                return authority
                    ? agentProjectAuthority.run(authority, () => entry.callback(parsed.data))
                    : entry.callback(parsed.data);
            }) as never,
        );

        try {
            const handler = createMcpHandler(() => mcp);
            await toNodeHandler(handler)(req, res, req.body);
        } catch (error) {
            if (!res.headersSent) {
                const safe = error instanceof McpReadError ? error.message : "MCP request failed";
                res.status(error instanceof McpReadError && error.code === "forbidden" ? 403 : 400).json({
                    error: safe,
                });
            }
        } finally {
            await mcp.close();
        }
    });
    router.all("/mcp", (_req, res) => {
        res.set("Allow", "POST").status(405).json({ error: "method_not_allowed" });
    });
    return router;
}
