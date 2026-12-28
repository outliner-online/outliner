import { browserSubmissions } from "./browser-submissions.js";
import { createCommentIdentityRouter } from "./comment-identities.js";
import { serverLogger as logger } from "./utils/log-manager.js";

import { Logger } from "@hocuspocus/extension-logger";
import { Hocuspocus, Server } from "@hocuspocus/server";
import cors from "cors";
import express, { type Request, type Response } from "express";
import helmet from "helmet";
import http from "http";
import { Socket } from "net";
import WebSocket, { WebSocketServer } from "ws";
import * as Y from "yjs";
import { checkContainerAccess as firestoreCheckContainerAccess } from "./access-control.js";
import { createAgentRouter } from "./agent-accounts.js";
import { requireAuth } from "./auth-middleware.js";
import { type Config } from "./config.js";
import { createDemoRouter } from "./demo-api.js";
import { isDemoProjectSlug } from "./demo-projects.js";
import { firebaseReadyPromise, firebaseState } from "./firebase-init.js";
import { logger as defaultLogger } from "./logger.js";
import { mcpProjectAccess } from "./mcp/agent-project-authority.js";
import { CreatePageTool } from "./mcp/create-page-tool.js";
import { CreateTableTool } from "./mcp/create-table-tool.js";
import { OutlinerGridPresentationService } from "./mcp/grid-presentation.js";
import { OutlinerKanbanCardMutationService } from "./mcp/kanban-card-mutations.js";
import { KanbanDefinitionTools } from "./mcp/kanban-definition-tools.js";
import { KanbanLifecycleTools } from "./mcp/kanban-lifecycle-tools.js";
import { OutlinerKanbanLifecycleService } from "./mcp/kanban-lifecycle.js";
import { KanbanObservationService } from "./mcp/kanban-observations.js";
import { OutlinerKanbanReadService } from "./mcp/kanban-read-service.js";
import { localMcpDiagnosticsConfig } from "./mcp/local-diagnostics.js";
import { createMcpRouter } from "./mcp/mcp-api.js";
import { OutlinerReadService } from "./mcp/outliner-read-service.js";
import { OutlinerRelationService } from "./mcp/relation-service.js";
import { acknowledgeScheduleStore, OutlinerScheduleService } from "./mcp/schedule-service.js";
import { OutlinerTableCreationService } from "./mcp/table-creation.js";
import { UpdateGridPresentationTool } from "./mcp/update-grid-presentation-tool.js";
import { getMetrics, recordMessage } from "./metrics.js";
import { NotificationEventsService } from "./notifications/mcp-events-service.js";
import { NotificationObservationRuntime } from "./notifications/observation-runtime.js";
import { loadPushConfig } from "./notifications/push-config.js";
import { createPushDeviceRouter } from "./notifications/push-device-api.js";
import { PushDeviceStore } from "./notifications/push-device-store.js";
import { NotificationSettingsService } from "./notifications/settings-service.js";
import { NotificationSettingsStore } from "./notifications/settings-store.js";
import { ViewObservationService } from "./notifications/view-observation.js";
import { WebPushDeliveryAdapter } from "./notifications/web-push-delivery.js";
import { getOAuthFirebaseWebConfig } from "./oauth/authorize-page.js";
import { createOAuthRouter } from "./oauth/oauth-api.js";
import { createDocumentLoader, createDocumentStore, createPersistence } from "./persistence.js";
import { createProjectDirectoryRouter } from "./project-directory-api.js";
import { getDefaultProjectDirectoryProvider, type ProjectDirectoryProvider } from "./project-directory-provider.js";
import { parseRoom } from "./room-validator.js";
import { handleStoreDocumentForSchedules } from "./scheduler/schedule-indexer.js";
import { createScheduleRunRouter } from "./scheduler/schedule-run-api.js";
import { JobScheduler } from "./scheduler/Scheduler.js";
import { createSeedRouter } from "./seed-api.js";
import { createSqlCatalogRouter } from "./sql-catalog-routes.js";
import { getClientIp } from "./utils/ip.js";
import {
    refreshClientLogStream,
    refreshMcpLogStream,
    refreshServerLogStream,
    refreshTelemetryLogStream,
    rotateClientLogs,
    rotateMcpLogs,
    rotateServerLogs,
    rotateTelemetryLogs,
} from "./utils/log-manager.js";
import { sanitizeUrl } from "./utils/sanitize.js";
import { verifyIdTokenCached as defaultVerifyToken } from "./websocket-auth.js";

interface ServerOverrides {
    checkContainerAccess?: typeof firestoreCheckContainerAccess;
    verifyIdTokenCached?: typeof defaultVerifyToken;
    directory?: ProjectDirectoryProvider;
    isolatedAgentMcp?: boolean;
    notificationEventsSender?: Parameters<typeof NotificationEventsService.create>[3];
}

export interface ConnectionContext {
    user: { uid: string; };
    room: import("./room-validator.js").RoomInfo;
    ip?: string;
}

export async function startServer(
    config: Config,
    logger = defaultLogger,
    overrides: ServerOverrides = {},
) {
    const mcpDiagnostics = localMcpDiagnosticsConfig();
    if (mcpDiagnostics.firebaseMode === "production") {
        logger.warn(
            { event: "mcp_production_firebase_diagnostics" },
            "WARNING: LOCAL READ-ONLY MCP DIAGNOSTICS ARE CONNECTED TO PRODUCTION FIREBASE",
        );
    } else if (mcpDiagnostics.enabled) {
        logger.info(
            { event: "mcp_local_diagnostics", firebaseMode: "emulator" },
            "Local read-only MCP diagnostics enabled with Firebase emulators",
        );
    }
    // Fail at startup rather than during a user's OAuth redirect when the
    // production Firebase Web App configuration is incomplete.
    if (process.env.NODE_ENV === "production") getOAuthFirebaseWebConfig();

    // SECURITY CRITICAL: Prevent accidental authentication bypass in production
    if (process.env.ALLOW_TEST_ACCESS === "true") {
        if (process.env.NODE_ENV === "production") {
            throw new Error(
                "SECURITY CRITICAL: ALLOW_TEST_ACCESS is enabled in PRODUCTION! Authentication bypass is active. Server refusing to start.",
            );
        }

        const allowedOrigins = config.ORIGIN_ALLOWLIST.split(",").map(o => o.trim()).filter(Boolean);
        if (allowedOrigins.length > 0) {
            const hasNonLocalhostOrigin = allowedOrigins.some(origin => {
                return !origin.includes("localhost") && !origin.includes("127.0.0.1");
            });

            if (hasNonLocalhostOrigin) {
                throw new Error(
                    "SECURITY CRITICAL: ALLOW_TEST_ACCESS is enabled with a non-localhost CORS ORIGIN_ALLOWLIST. Authentication bypass is active. Server refusing to start.",
                );
            }
        }
    }

    const directory = overrides.directory ?? getDefaultProjectDirectoryProvider();
    const checkContainerAccess = overrides.checkContainerAccess
        ?? ((uid: string, projectId: string) => directory.checkAccess(uid, projectId));
    const verifyIdTokenCached = overrides.verifyIdTokenCached || defaultVerifyToken;

    // Create Express app for API endpoints
    const app = express();

    // CORS configuration
    const allowedOrigins = new Set(
        config.ORIGIN_ALLOWLIST.split(",").map(o => o.trim()).filter(Boolean),
    );

    // SECURITY CRITICAL: Refuse to start in production if CORS is overly permissive unless ALLOW_ALL_ORIGINS is explicit
    let corsCredentials = true;
    if (allowedOrigins.size === 0 && process.env.NODE_ENV === "production") {
        if (process.env.ALLOW_ALL_ORIGINS === "true") {
            logger.warn(
                "SECURITY WARNING: CORS is configured to allow ALL origins in production. Set ORIGIN_ALLOWLIST to restrict access. Credentials are disabled.",
            );
            corsCredentials = false;
        } else {
            throw new Error(
                "SECURITY CRITICAL: ORIGIN_ALLOWLIST is empty in production. This allows any website to make credentialed requests. Server refusing to start. Set ORIGIN_ALLOWLIST or set ALLOW_ALL_ORIGINS=true.",
            );
        }
    } else if (allowedOrigins.size === 0) {
        if (process.env.ALLOW_ALL_ORIGINS === "true") {
            corsCredentials = false;
        }
    }

    const corsOptions: cors.CorsOptions = {
        origin: (origin, callback) => {
            // Allow requests with no origin (like mobile apps or curl requests)
            if (!origin) return callback(null, true);

            // If allowlist is empty, allow all
            if (allowedOrigins.size === 0) return callback(null, true);

            if (allowedOrigins.has(origin)) {
                return callback(null, true);
            } else {
                return callback(null, false);
            }
        },
        credentials: corsCredentials,
    };

    const globalCors = cors(corsOptions);
    app.use((req, res, next) => {
        if (req.path === "/api/seed-demo") {
            return next();
        }
        return globalCors(req, res, next);
    });

    // Add security headers
    app.use(helmet());

    // Add JSON body parser middleware
    app.use(express.json());

    const server = http.createServer(app);

    const disablePersistence = process.env.DISABLE_PERSISTENCE === "true";
    const persistence = disablePersistence ? undefined : await createPersistence(config);

    // Additional check to ensure Persistence is ready
    if (persistence) {
        logger.info({ event: "persistence_ready" }, "Persistence initialized: ENABLED");
        logger.debug("Persistence: ENABLED (SQLite)");
    } else {
        logger.warn({ event: "persistence_disabled" }, "Persistence initialized: DISABLED");
        logger.debug("Persistence: DISABLED");
    }

    const intervals: NodeJS.Timeout[] = [];

    // Rate limiting state
    const ipCounts = new Map<string, number>();
    const roomCounts = new Map<string, number>();
    const connectionRateLimits = new Map<string, number[]>();
    let totalSockets = 0;

    // Helper to check rate limit
    const checkRateLimit = (ip: string): boolean => {
        const now = Date.now();
        const windowStart = now - config.RATE_LIMIT_WINDOW_MS;
        let timestamps = connectionRateLimits.get(ip) || [];
        timestamps = timestamps.filter(t => t > windowStart);

        if (timestamps.length >= config.RATE_LIMIT_MAX_REQUESTS) {
            // Keep the filtered list even if rejected, to avoid memory leak of old timestamps
            connectionRateLimits.set(ip, timestamps);
            return false;
        }

        timestamps.push(now);
        connectionRateLimits.set(ip, timestamps);
        return true;
    };

    // Rate limiter cleanup interval
    intervals.push(setInterval(() => {
        const now = Date.now();
        const windowStart = now - config.RATE_LIMIT_WINDOW_MS;
        for (const [ip, timestamps] of connectionRateLimits) {
            const valid = timestamps.filter(t => t > windowStart);
            if (valid.length === 0) {
                connectionRateLimits.delete(ip);
            } else if (valid.length < timestamps.length) {
                connectionRateLimits.set(ip, valid);
            }
        }
    }, config.RATE_LIMIT_WINDOW_MS * 5));

    // Rate limiter middleware
    const rateLimiterMiddleware = (req: express.Request, res: express.Response, next: express.NextFunction) => {
        const clientIp = getClientIp(req, config);

        if (!checkRateLimit(clientIp)) {
            logger.warn({ event: "http_rate_limit_exceeded", ip: clientIp, path: req.path });
            res.status(429).json({ error: "Too Many Requests" });
            return;
        }
        next();
    };

    // Apply rate limiter middleware globally
    app.use(rateLimiterMiddleware);

    // Detailed Health/Debug endpoint
    app.get("/health", (req: Request, res: Response) => {
        const response: Record<string, unknown> = {
            status: firebaseState === "failed" ? "degraded" : "ok",
            firebase: firebaseState,
            timestamp: new Date().toISOString(),
        };

        // SECURITY: Only expose detailed info in non-production environments
        // In production, we don't want to leak environment details or headers (even redacted)
        if (process.env.NODE_ENV !== "production") {
            const headers = { ...req.headers };
            // Redact sensitive headers
            delete headers.authorization;
            delete headers.cookie;

            response.env = process.env.NODE_ENV;
            response.headers = headers;
        }

        res.json(response);
    });

    app.get("/api/deployment", (_req, res) => {
        res.json({ deploymentMode: "cloud" });
    });

    const extensions: unknown[] = [
        new Logger({}),
    ];

    if (persistence) {
        extensions.push(persistence);
    }

    const hocuspocus = new Hocuspocus(
        {
            name: "hocuspocus-fluid-outliner",
            extensions: extensions as unknown as import("@hocuspocus/server").Extension[],
            debounce: 500,
            async onConnect(data: import("@hocuspocus/server").onConnectPayload<ConnectionContext>) {
                const ip = data.context?.ip
                    || (data.requestHeaders as unknown as Record<string, string | undefined>)?.["x-forwarded-for"]
                    || (data.request as { socket?: { remoteAddress?: string; }; }).socket?.remoteAddress || "unknown";
                logger.debug(`[Hocuspocus] onConnect: room=${data.documentName}, ip=${ip}`);
            },
            async onAuthenticate(
                data: import("@hocuspocus/server").onAuthenticatePayload<ConnectionContext>,
            ): Promise<ConnectionContext> {
                // Perform async auth (token verification + access check) HERE inside the Hocuspocus hook.
                // We cannot do this before handleConnection because the client immediately sends the Auth message
                // after the WS handshake, and if we await async operations first the message would be lost
                // (no listener registered yet), causing a 30-second timeout.
                const request = data.request;
                const requestHeaders = data.requestHeaders;
                const token = data.token;
                logger.debug(
                    `[Hocuspocus] onAuthenticate: room=${data.documentName}, token=${token ? "FOUND" : "MISSING"}`,
                );

                const room = parseRoom(data.documentName);

                if (room && isDemoProjectSlug(room.project)) {
                    logger.debug(`[Hocuspocus] onAuthenticate: Anonymous demo access for room=${data.documentName}`);
                    return {
                        user: { uid: "anonymous-demo" },
                        room,
                    };
                }

                if (firebaseState !== "ready") {
                    if (firebaseState === "failed") {
                        throw Object.assign(new Error("Authentication failed: Firebase initialization failed"), {
                            code: 4001,
                            reason: "FIREBASE_INIT_FAILED",
                        });
                    }
                    if (firebaseReadyPromise) {
                        try {
                            await Promise.race([
                                firebaseReadyPromise,
                                new Promise((_, reject) =>
                                    setTimeout(() => reject(new Error("Timeout waiting for Firebase")), 5000)
                                ),
                            ]);
                        } catch (err) {
                            throw Object.assign(
                                new Error(
                                    `Authentication failed: Firebase not ready (${
                                        err instanceof Error
                                            ? err instanceof Error ? err.message : String(err)
                                            : String(err)
                                    })`,
                                ),
                                { code: 4001, reason: "FIREBASE_NOT_READY" },
                            );
                        }
                    } else {
                        throw Object.assign(new Error("Authentication failed: Firebase not initialized"), {
                            code: 4001,
                        });
                    }
                }

                if (!room?.project) {
                    throw Object.assign(new Error("Authentication failed: Invalid room format"), { code: 4001 });
                }

                if (!token) {
                    throw Object.assign(new Error("Authentication failed: No token provided"), { code: 4001 });
                }

                let decoded;
                try {
                    decoded = await verifyIdTokenCached(token);
                } catch (err: unknown) {
                    // Re-throw so Hocuspocus sends 4001 Unauthorized to client
                    throw err;
                }

                const hasAccess = await checkContainerAccess(decoded.uid, room.project);
                if (!hasAccess) {
                    throw Object.assign(new Error("Access denied"), { code: 4003, reason: "FORBIDDEN" });
                }

                logger.debug(
                    `[Hocuspocus] onAuthenticate: Authorized uid=${decoded.uid} for room=${data.documentName}`,
                );
                // Return context additions — merged into connection context
                return {
                    user: { uid: decoded.uid },
                    room,
                };
            },
            beforeHandleMessage: browserSubmissions<ConnectionContext>(persistence, async (context, project) => {
                if (isDemoProjectSlug(project)) return undefined;
                if (!await checkContainerAccess(context.user.uid, project)) {
                    throw Object.assign(new Error("Access denied"), { code: 4003, reason: "FORBIDDEN" });
                }
                return context.user.uid;
            }),
            async onAfterAuthenticate(data: import("@hocuspocus/server").onAuthenticatePayload<ConnectionContext>) {
                logger.debug(`[Hocuspocus] onAfterAuthenticate: room=${data.documentName}`);
            },
            async onLoadDocument(data: import("@hocuspocus/server").onLoadDocumentPayload<ConnectionContext>) {
                logger.debug(`[Hocuspocus] onLoadDocument: room=${data.documentName}`);
                return data.document;
            },
            async afterLoadDocument(data: import("@hocuspocus/server").onLoadDocumentPayload<ConnectionContext>) {
                // Project documents only: a table subdoc carries no isResetting flag.
                const demoRoom = parseRoom(data.documentName);
                if (demoRoom && !demoRoom.table && isDemoProjectSlug(demoRoom.project)) {
                    try {
                        const doc = data.document;
                        const meta = doc.getMap("metadata");
                        if (meta.get("isResetting")) {
                            logger.info("[Hocuspocus] Clearing stale isResetting flag in demo document");
                            meta.set("isResetting", false);
                        }
                    } catch (err) {
                        logger.error({
                            err: err instanceof Error
                                ? { message: err.message, name: err.name, stack: err.stack }
                                : err,
                        }, "[Hocuspocus] Failed to clear isResetting in demo document");
                    }
                }
            },
            async onStoreDocument(data: import("@hocuspocus/server").onStoreDocumentPayload<ConnectionContext>) {
                if (persistence) {
                    // Hocuspocus awaits the SQLite extension's checkpoint before
                    // this hook, and skips this hook when the checkpoint throws.
                    acknowledgeScheduleStore(data);
                    await handleStoreDocumentForSchedules(
                        data,
                        persistence.db,
                    );
                }
            },
            async beforeUnloadDocument(data: import("@hocuspocus/server").beforeUnloadDocumentPayload) {
                // A delayed unload for an old document must not evict a newer
                // incarnation that already owns the same room name.
                if (data.instance.documents.get(data.documentName) !== data.document) {
                    throw new Error("Refusing stale document unload");
                }
            },
            async onDisconnect(data: import("@hocuspocus/server").onDisconnectPayload<ConnectionContext>) {
                logger.debug(`[Hocuspocus] onDisconnect: room=${data.documentName}`);
            },
        } as Partial<import("@hocuspocus/server").Configuration<ConnectionContext>>,
    );

    const wss = new WebSocketServer({ noServer: true });

    // Schedule rule execution (SQL jobs against table docs). Declared here so
    // the "Run now" route below can reach it; it is constructed once the
    // persistence database is known (see further down).
    let jobScheduler: JobScheduler | undefined;

    // API Routes
    app.get("/", (_req, res) => {
        res.send("ok");
    });

    app.get("/metrics", requireAuth, (_req, res) => {
        res.json(getMetrics(hocuspocus as unknown as import("@hocuspocus/server").Server));
    });

    app.use("/api/agents", createAgentRouter());
    app.use("/api/comment-identities", createCommentIdentityRouter(hocuspocus, checkContainerAccess));

    // Seed API - use Hocuspocus's openDirectConnection for proper document lifecycle
    app.use("/api", createSeedRouter(hocuspocus, { directory }));

    // Canonical resource-side project metadata used by both the web client and MCP.
    app.use("/api", createProjectDirectoryRouter({ verifyToken: verifyIdTokenCached, directory }));

    // Cloud-only, account-bound Web Push enrollment. The SQLite handle opens
    // during Hocuspocus configuration, so absence is represented as 503.
    let pushDeviceStore: PushDeviceStore | undefined;
    if (persistence?.db) {
        pushDeviceStore = new PushDeviceStore(persistence.db);
        pushDeviceStore.initialize();
    }
    const pushConfig = loadPushConfig();
    app.use("/api",
        createPushDeviceRouter({ store: pushDeviceStore, config: pushConfig, verifyToken: verifyIdTokenCached }));

    // Demo API - anonymous access for the public demo page
    app.use("/api", createDemoRouter(hocuspocus, config));

    // Manual "Run now" execution of a schedule rule. The scheduler is created
    // further down (it needs the persistence database), so the route resolves
    // it lazily and answers 503 until it exists.
    app.use(
        "/api",
        createScheduleRunRouter(hocuspocus as unknown as Hocuspocus, () => jobScheduler, {
            checkContainerAccess,
            verifyIdTokenCached,
        }),
    );

    // Authorized browser transport for the Project SQL catalog (issue #5574).
    // Reads and mutations reuse the revision-bound SqlCatalogMutationService;
    // the panel never publishes Yjs updates directly.
    app.use(
        "/api",
        createSqlCatalogRouter(
            hocuspocus as unknown as Hocuspocus,
            persistence ? createDocumentStore(persistence) : undefined,
            { checkContainerAccess, verifyIdTokenCached },
        ),
    );

    // OAuth 2.0/OIDC bridge for ChatGPT/MCP clients (issue #5032): authorizes
    // via the existing Firebase Auth Google sign-in flow and mints
    // Outliner-scoped access/refresh tokens bound to the Firebase uid.
    const isolatedAgentMcp = overrides.isolatedAgentMcp === true && process.env.NODE_ENV === "test";
    app.use(createOAuthRouter({ verifyIdTokenCached, isolatedAgentValidation: isolatedAgentMcp }));

    // Standards-compatible, stateless Streamable HTTP MCP endpoint. Every
    // project operation reuses the established projectUsers ACL and direct
    // Hocuspocus document lifecycle.
    const checkMcpAccess = isolatedAgentMcp ? mcpProjectAccess(checkContainerAccess) : checkContainerAccess;
    const mcpRelations = new OutlinerRelationService(hocuspocus, checkMcpAccess);
    // One process-local authority owns live-room continuity for later Kanban
    // readers/mutators. It intentionally is not an MCP endpoint by itself.
    const kanbanObservations = new KanbanObservationService(hocuspocus);
    // Standalone Table creation (issue #5411) acknowledges success only once
    // both the prepared Table room and the registry publication are stored.
    const tableCreation = new OutlinerTableCreationService(
        hocuspocus,
        checkMcpAccess,
        persistence ? createDocumentStore(persistence) : undefined,
    );
    // Revision-checked Grid presentation updates (issue #5435) acknowledge an
    // apply only once the resulting project room is stored.
    const gridPresentation = new OutlinerGridPresentationService(
        hocuspocus,
        checkMcpAccess,
        persistence ? createDocumentStore(persistence) : undefined,
    );
    const documentStore = persistence ? createDocumentStore(persistence) : undefined;
    const kanbanMutations = new OutlinerKanbanCardMutationService(
        hocuspocus,
        checkMcpAccess,
        kanbanObservations,
        documentStore,
    );
    const mcpReads = new OutlinerReadService(
        hocuspocus,
        checkMcpAccess,
        uid =>
            directory.listDescriptors(uid, error => {
                logger.warn(
                    {
                        event: "project_directory_descriptor_quarantined",
                        directoryErrorCode: error.code,
                        ...error.debug,
                    },
                    "Quarantined malformed accessible project descriptor",
                );
            }),
    );
    const kanbanReads = new OutlinerKanbanReadService(hocuspocus, checkMcpAccess, kanbanObservations);
    const notificationSettings = new NotificationSettingsService(
        new NotificationSettingsStore(() => persistence?.db),
        {
            assertTarget: async (uid, target) => {
                if (target.kind === "grid") await mcpReads.getGrid(uid, target.projectId, target.objectId);
                else if (target.kind === "calendar") await mcpReads.getCalendar(uid, target.projectId, target.objectId);
                else await kanbanReads.assertTargetExists(uid, target.projectId, target.objectId);
            },
            listTargets: (uid, projectId) => mcpReads.listNotificationTargets(uid, projectId),
        },
    );
    const notificationRuntime = new NotificationObservationRuntime(
        notificationSettings,
        new ViewObservationService(hocuspocus, checkContainerAccess),
        checkContainerAccess,
    );
    notificationSettings.setObservationStatusProvider(uid => notificationRuntime.status(uid));
    const mobileNotifications = new WebPushDeliveryAdapter(notificationRuntime, pushDeviceStore, {
        config: () => pushConfig,
        onResult: outcome => logger.debug({ event: "notification_mobile_result", ...outcome }),
    });
    const notificationEvents = NotificationEventsService.create(
        () => persistence?.db,
        config.NOTIFICATION_CREDENTIAL_KEY,
        notificationRuntime,
        overrides.notificationEventsSender,
    );
    notificationRuntime.start();
    app.use(createMcpRouter(
        mcpReads,
        undefined,
        undefined,
        mcpRelations,
        new OutlinerScheduleService(hocuspocus, checkMcpAccess, mcpRelations, {
            getScheduleCursor(projectId, ruleId) {
                if (!persistence?.db) return undefined;
                try {
                    const row = persistence.db.prepare(`
                        SELECT next_run_at, occurrence_seq FROM schedule_index
                        WHERE room = ? AND rule_id = ? AND next_run_at IS NOT NULL
                    `).get(`projects/${projectId}`, ruleId) as
                        | { next_run_at: string; occurrence_seq: number; }
                        | undefined;
                    return row
                        ? { nextRunAt: row.next_run_at, occurrenceSeq: row.occurrence_seq }
                        : undefined;
                } catch {
                    // Persistence opens asynchronously and the index may not
                    // exist during early MCP reads. Stored Schedule state is
                    // still a safe fallback until indexing completes.
                    return undefined;
                }
            },
        }, persistence ? createDocumentLoader(persistence) : undefined),
        // One long-lived instance: its replay window spans MCP requests.
        new CreateTableTool(tableCreation, checkMcpAccess),
        // One long-lived instance: its replay window spans MCP requests.
        new UpdateGridPresentationTool(gridPresentation, checkMcpAccess),
        kanbanReads,
        kanbanMutations,
        new KanbanDefinitionTools(
            hocuspocus,
            checkMcpAccess,
            kanbanObservations,
            persistence ? createDocumentStore(persistence) : undefined,
        ),
        new KanbanLifecycleTools(
            new OutlinerKanbanLifecycleService(
                kanbanObservations,
                checkMcpAccess,
                persistence ? createDocumentStore(persistence) : undefined,
            ),
        ),
        notificationSettings,
        notificationEvents,
        new CreatePageTool(hocuspocus, checkMcpAccess,
            () => persistence?.db?.open && !persistence.db.readonly ? documentStore : undefined),
        isolatedAgentMcp
            ? (uid, projectId, tx) =>
                (overrides.checkContainerAccess ?? firestoreCheckContainerAccess)(
                    uid,
                    projectId,
                    undefined,
                    tx,
                )
            : undefined,
    ));

    // Log rotation endpoint
    app.post("/api/rotate-logs", requireAuth, async (req: Request, res: Response) => {
        try {
            const clientRotated = await rotateClientLogs(2);
            const telemetryRotated = await rotateTelemetryLogs(2);
            const mcpRotated = await rotateMcpLogs(2);
            const serverRotated = await rotateServerLogs(2);

            if (clientRotated) {
                refreshClientLogStream();
            }
            if (telemetryRotated) {
                refreshTelemetryLogStream();
            }
            if (mcpRotated) {
                refreshMcpLogStream();
            }
            if (serverRotated) {
                refreshServerLogStream();
            }

            res.status(200).json({
                success: true,
                clientRotated,
                telemetryRotated,
                mcpRotated,
                serverRotated,
                timestamp: new Date().toISOString(),
            });

            logger.info(`Log rotation completed: ${
                JSON.stringify({
                    clientRotated,
                    telemetryRotated,
                    mcpRotated,
                    serverRotated,
                    timestamp: new Date().toISOString(),
                })
            }`);
        } catch (error: unknown) {
            const errorMessage = error instanceof Error
                ? error instanceof Error ? error.message : String(error)
                : String(error);
            logger.error(
                { error: new Error(`Log rotation error: ${errorMessage}`) },
                `Log rotation error: ${errorMessage}`,
            );
            res.status(500).json({
                success: false,
                error: errorMessage,
            });
        }
    });

    // Explicitly handle upgrade requests to ensure Hocuspocus receives them
    server.on("upgrade", (request: http.IncomingMessage, socket: Socket, head: Buffer) => {
        wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
            // --- Synchronous pre-checks only ---
            // IMPORTANT: Do NOT await async operations here before calling handleConnection!
            // The client immediately sends a Hocuspocus Auth message after the WS handshake.
            // If we await async ops (token verification, Firestore access check) first,
            // the Auth message arrives before the Hocuspocus message listener is registered
            // and gets silently dropped. Hocuspocus then waits forever → 30-second timeout.
            // All async auth is performed inside the onAuthenticate Hocuspocus hook instead.

            const ip = getClientIp(request, config);
            const origin = request.headers.origin || "";
            if (process.env.NODE_ENV === "production") {
                logger.debug({ headers: request.headers }, "[DEBUG] Upgrade Headers");
                logger.debug({ ip }, "[DEBUG] Detected IP");
            }

            const rejectSync = (code: number, reason: string) => {
                logger.warn({ event: "ws_connection_denied", reason, code, ip });
                ws.close(code, reason);
            };

            // 1. Rate Limiting (synchronous)
            if (!checkRateLimit(ip)) {
                return rejectSync(4004, "RATE_LIMIT_EXCEEDED");
            }

            // 2. CORS check (synchronous)
            const isLocal = ip === "127.0.0.1" || ip === "::1";
            if (!isLocal) {
                if (allowedOrigins.size > 0) {
                    if (!allowedOrigins.has(origin)) {
                        return rejectSync(4003, "ORIGIN_NOT_ALLOWED");
                    }
                } else if (process.env.NODE_ENV === "production" && process.env.ALLOW_ALL_ORIGINS !== "true") {
                    // This case should theoretically be caught at startup, but for completeness:
                    return rejectSync(4003, "ORIGIN_NOT_ALLOWED");
                }
            }

            // 3. Socket limits (synchronous)
            if (totalSockets >= config.MAX_SOCKETS_TOTAL) {
                return rejectSync(4008, "MAX_SOCKETS_TOTAL");
            }
            if ((ipCounts.get(ip) ?? 0) >= config.MAX_SOCKETS_PER_IP) {
                return rejectSync(4008, "MAX_SOCKETS_PER_IP");
            }

            let documentName = "";
            if (request.url) {
                const urlPath = request.url.split("?")[0];
                documentName = urlPath.replace(/^\/+/, "");
            }
            const room = parseRoom(documentName);
            if (!room?.project) {
                return rejectSync(4001, "INVALID_ROOM");
            }

            const isDemoRoom = isDemoProjectSlug(room.project);

            // 4. Validate token presence (synchronous, no network calls)
            // Note: We bypass strict HTTP Upgrade token presence validation because the client
            // never sends the token in the initial HTTP upgrade URL, as doing so could leak
            // it into proxy/access logs. When connecting or using the HocuspocusProvider's native
            // token refresh, the token is sent exclusively inside the payload of the first WebSocket
            // `MessageType.Auth` frame, which happens AFTER the upgrade. We enforce token presence
            // during `onAuthenticate` instead. We just ensure we don't immediately reject.

            // 5. Check room connection limit (synchronous)
            const currentRoomCount = roomCounts.get(documentName) ?? 0;
            if (currentRoomCount >= config.MAX_SOCKETS_PER_ROOM) {
                return rejectSync(4006, "MAX_SOCKETS_PER_ROOM");
            }

            // 6. Update counters
            totalSockets++;
            ipCounts.set(ip, (ipCounts.get(ip) ?? 0) + 1);
            roomCounts.set(documentName, (roomCounts.get(documentName) ?? 0) + 1);
            logger.info({ event: "ws_connection_accepted", room: documentName });

            let clientConnection: any; // Type issues with ClientConnection

            // Register close handler before try/catch so counters are always decremented
            // even if handleConnection throws and we manually close the socket
            ws.on("close", (code: number, reason: Buffer) => {
                totalSockets--;
                if (totalSockets < 0) totalSockets = 0;
                if (ip) {
                    const count = (ipCounts.get(ip) ?? 1) - 1;
                    if (count <= 0) ipCounts.delete(ip);
                    else ipCounts.set(ip, count);
                }
                if (documentName) {
                    const count = (roomCounts.get(documentName) ?? 1) - 1;
                    if (count <= 0) roomCounts.delete(documentName);
                    else roomCounts.set(documentName, count);
                }
                if (clientConnection) {
                    clientConnection.handleClose({ code, reason: reason.toString() });
                }
            });

            // 7. Immediately hand over to Hocuspocus with minimal initial context (ip only).
            //    Async auth (token verification + access check) is done in onAuthenticate hook.
            try {
                // Convert Node IncomingMessage to web-standard Request for Hocuspocus 4
                const protocol = request.headers["x-forwarded-proto"] || "http";
                const host = request.headers.host || "localhost";
                const webRequest = new Request(new URL(request.url || "/", `${protocol}://${host}`).toString(), {
                    headers: request.headers as Record<string, string>,
                    method: request.method,
                });

                clientConnection = hocuspocus.handleConnection(ws, webRequest, { ip } as unknown as ConnectionContext); // Partial context initially

                ws.on("message", (data: any) => {
                    recordMessage();
                    const len = data.byteLength || data.length || 0;
                    if (len > config.MAX_MESSAGE_SIZE_BYTES) {
                        logger.warn({
                            event: "ws_connection_closed",
                            reason: "message_too_large",
                            size: len,
                            documentName,
                        });
                        // Send a stateless message indicating message too large before closing
                        // Yjs payload format for stateless message:
                        // message-type: 5 (Stateless)
                        // length of custom message
                        // custom message payload (stringified JSON)
                        // Since we just want to send a raw JSON to Hocuspocus client,
                        // HocuspocusProvider handles 'stateless' if message type is 5.
                        try {
                            const errorMsg = JSON.stringify({
                                error: "MESSAGE_TOO_LARGE",
                                size: len,
                                limit: config.MAX_MESSAGE_SIZE_BYTES,
                            });
                            // Send stateless JSON error so the client can handle the size limit gracefully.
                            if (clientConnection) {
                                clientConnection.sendStateless(errorMsg);
                            }
                        } catch (err) {
                            logger.error({
                                error: err instanceof Error
                                    ? { message: err.message, name: err.name, stack: err.stack }
                                    : err,
                            }, "Failed to send stateless message for 4005");
                        }
                        ws.close(4005, "MESSAGE_TOO_LARGE");
                        return;
                    }
                    if (clientConnection) {
                        clientConnection.handleMessage(data);
                    }
                });
            } catch (e) {
                logger.error(
                    { error: e instanceof Error ? { message: e.message, name: e.name, stack: e.stack } : e },
                    "Error handling Hocuspocus connection",
                );
                ws.close(1011);
            }
        });
    });

    // The index of due rules lives in the persistence database, so the
    // scheduler only runs when persistence is enabled. The database itself is
    // opened asynchronously by the extension, so the scheduler resolves it on
    // one of its first ticks.
    if (persistence && process.env.DISABLE_JOB_SCHEDULER !== "true") {
        jobScheduler = new JobScheduler(hocuspocus as unknown as Hocuspocus);
        if (persistence.db) jobScheduler.setDb(persistence.db);
        const intervalMs = Number(process.env.JOB_SCHEDULER_INTERVAL_MS ?? 60000);
        jobScheduler.start(Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 60000);
        logger.info({ event: "job_scheduler_started" }, "Schedule rule executor started");
    }

    // Listen
    server.listen(config.PORT, config.LISTEN_HOST, () => {
        logger.info({ port: config.PORT }, "Hocuspocus server listening");
    });

    const shutdown = async () => {
        intervals.forEach(clearInterval);
        mobileNotifications.close();
        await notificationEvents.close();
        await notificationRuntime.close();
        // Awaited so the scheduler's worker releases its Postgres WASM heap
        // before the process goes down.
        await jobScheduler?.stop();
        // Observation leases must leave while Hocuspocus can still perform
        // their normal/orphan-safe direct-connection release.
        await kanbanObservations.dispose();
        // HTTP shutdown alone does not wait for upgraded sockets. Keep the
        // maintenance fence until cached rooms can no longer serve clients.
        const closed = new Promise<void>(resolve => server.close(() => resolve()));
        const disconnected = new Promise<void>(resolve => wss.close(() => resolve()));
        for (const client of wss.clients) client.close(1001, "Server shutting down");
        await Promise.all([closed, disconnected, hocuspocus.destroy()]);
        persistence?.db?.close();
    };

    return {
        server,
        hocuspocus,
        persistence,
        tableCreation,
        gridPresentation,
        mcpRelations,
        kanbanObservations,
        notificationSettings,
        notificationRuntime,
        shutdown,
    };
}
