import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex, Readable } from "node:stream";
import type * as Y from "yjs";
import { loadConfig } from "../../../server/src/config";
import { startOnPremServer } from "../../../server/src/onprem-server";
import { createDocumentLoader, createDocumentStore } from "../../../server/src/persistence";

const MIME: Record<string, string> = {
    ".css": "text/css",
    ".html": "text/html",
    ".js": "text/javascript",
    ".json": "application/json",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
};
export interface TransportEvent {
    id: number;
    kind:
        | "http-start"
        | "http-headers"
        | "http-client-abort"
        | "http-lifecycle-cancel"
        | "http-upstream-error"
        | "ws-open"
        | "ws-upstream-data"
        | "ws-client-close"
        | "ws-client-socket-close"
        | "ws-client-reset-request"
        | "ws-upstream-reset-request"
        | "ws-upstream-close"
        | "ws-upstream-socket-close"
        | "ws-client-close-held"
        | "ws-upstream-close-held"
        | "ws-client-cleanup-destroy"
        | "ws-upstream-cleanup-destroy"
        | "ws-cleanup-complete";
    url: string;
}
interface Exchange {
    id: number;
    url: string;
    downstreamResponse: http.ServerResponse;
    upstreamRequest: http.ClientRequest;
    upstreamResponse?: http.IncomingMessage;
    terminal: boolean;
}
interface Tunnel {
    id: number;
    url: string;
    client: Duplex;
    upstream: net.Socket;
    clientDestroyedByCleanup: boolean;
    upstreamDestroyedByCleanup: boolean;
    observed: Set<"ws-client-close" | "ws-upstream-close">;
    cleanupScheduled: boolean;
    socketObservations: {
        side: "client" | "upstream";
        event: "end" | "error" | "close";
        errorCode?: string;
        hadError?: boolean;
        clientDestroyed: boolean;
        upstreamDestroyed: boolean;
        clientDestroyedByCleanup: boolean;
        upstreamDestroyedByCleanup: boolean;
    }[];
    controlledFirstTerminal?: "ws-client-close" | "ws-upstream-close";
    deliveredTerminals: Set<"ws-client-close" | "ws-upstream-close">;
    heldTerminalCallback?: "ws-client-close" | "ws-upstream-close";
    callbackHold?: {
        kind: "ws-client-close" | "ws-upstream-close";
        reached: () => void;
        deliver?: () => void;
    };
}

export class OnPremProductionStack {
    // Fixture-only links exercise the real router's delegated anchor handling.
    fixtureNavigationLinks: { label: string; href: string; }[] = [];
    readonly password = "correct horse battery staple";
    readonly dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "outliner-client-onprem-"));
    readonly backendPort: number;
    readonly originPort: number;
    private backend?: Awaited<ReturnType<typeof startOnPremServer>>;
    private gateway?: http.Server;
    private sessionBodyGate?: Promise<void>;
    private sessionBodyReached?: Promise<void>;
    private markSessionBodyReached?: () => void;
    private readonly exchanges = new Set<Exchange>();
    private readonly tunnels = new Set<Tunnel>();
    private stopping = false;
    private nextTransportId = 1;
    private readonly transportEvents: TransportEvent[] = [];
    private readonly transportWaiters = new Set<(event: TransportEvent) => void>();

    transportSnapshot() {
        return [...this.transportEvents];
    }

    clearTransportEvents() {
        this.transportEvents.length = 0;
    }

    waitForTransportEvent(
        kind: TransportEvent["kind"] | readonly TransportEvent["kind"][],
        url: string,
        options: { id?: number; timeoutMs?: number; stage?: string; } = {},
    ): Promise<TransportEvent> {
        const kinds = Array.isArray(kind) ? kind : [kind];
        const matches = (event: TransportEvent) =>
            kinds.includes(event.kind) && event.url.includes(url)
            && (options.id === undefined || event.id === options.id);
        const existing = this.transportEvents.find(matches);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
            const timeoutMs = options.timeoutMs ?? 15_000;
            const waiter = (event: TransportEvent) => {
                if (!matches(event)) return;
                this.transportWaiters.delete(waiter);
                clearTimeout(timeout);
                resolve(event);
            };
            const timeout = setTimeout(() => {
                this.transportWaiters.delete(waiter);
                const tunnelState = [...this.tunnels].map(tunnel => ({
                    id: tunnel.id,
                    url: tunnel.url,
                    observed: [...tunnel.observed],
                    clientDestroyed: tunnel.client.destroyed,
                    upstreamDestroyed: tunnel.upstream.destroyed,
                    clientReadableEnded: tunnel.client.readableEnded,
                    upstreamReadableEnded: tunnel.upstream.readableEnded,
                    upstreamReadableFlowing: tunnel.upstream.readableFlowing,
                    upstreamReadableLength: tunnel.upstream.readableLength,
                    upstreamWritableFinished: tunnel.upstream.writableFinished,
                    upstreamWritableLength: tunnel.upstream.writableLength,
                    clientWritableEnded: tunnel.client.writableEnded,
                    upstreamWritableEnded: tunnel.upstream.writableEnded,
                    controlledFirstTerminal: tunnel.controlledFirstTerminal,
                    heldTerminalCallback: tunnel.heldTerminalCallback,
                    explicitCallbackHold: tunnel.callbackHold?.kind,
                    deliveredTerminals: [...tunnel.deliveredTerminals],
                    socketObservations: tunnel.socketObservations,
                    clientDestroyedByCleanup: tunnel.clientDestroyedByCleanup,
                    upstreamDestroyedByCleanup: tunnel.upstreamDestroyedByCleanup,
                }));
                reject(
                    new Error(
                        `Timed out after ${timeoutMs}ms waiting for ${options.stage ?? kind} `
                            + `(id=${options.id ?? "any"}, url=${url}); events=${
                                JSON.stringify(this.transportEvents)
                            }; `
                            + `openTunnels=${JSON.stringify(tunnelState)}`,
                    ),
                );
            }, timeoutMs);
            this.transportWaiters.add(waiter);
        });
    }

    tunnelSocketSnapshot(id: number) {
        const tunnel = [...this.tunnels].find(candidate => candidate.id === id);
        return tunnel?.socketObservations.map(observation => ({ ...observation }));
    }

    isTunnelOpen(id: number) {
        return [...this.tunnels].some(tunnel => tunnel.id === id);
    }

    controlTunnelTerminalOrder(id: number, first: "ws-client-close" | "ws-upstream-close") {
        const tunnel = [...this.tunnels].find(candidate => candidate.id === id);
        if (!tunnel) throw new Error(`No active tunnel ${id} to control`);
        if (tunnel.observed.size) throw new Error(`Tunnel ${id} already has terminal observations`);
        tunnel.controlledFirstTerminal = first;
    }

    holdTunnelTerminalCallback(id: number, kind: "ws-client-close" | "ws-upstream-close") {
        const tunnel = [...this.tunnels].find(candidate => candidate.id === id);
        if (!tunnel || tunnel.observed.size || tunnel.callbackHold) {
            throw new Error(`Tunnel ${id} is unavailable for a terminal callback barrier`);
        }
        const heldKind = kind === "ws-client-close" ? "ws-client-close-held" : "ws-upstream-close-held";
        // Use the same finite observer as all other transport barriers. Only a
        // real socket callback can emit this identity-bound held observation.
        const observed = this.waitForTransportEvent(heldKind, tunnel.url, {
            id,
            stage: `real ${kind} callback held before delivery`,
        });
        const hold: NonNullable<Tunnel["callbackHold"]> = {
            kind,
            reached: () => this.recordTransport({ id, kind: heldKind, url: tunnel.url }),
        };
        tunnel.callbackHold = hold;
        return {
            observed,
            release: () => {
                if (this.stopping || !this.tunnels.has(tunnel) || tunnel.callbackHold !== hold) {
                    throw new Error(`Tunnel ${id} ended before its terminal callback was released`);
                }
                if (!hold.deliver) throw new Error(`Tunnel ${id} has no real terminal callback to release`);
                tunnel.callbackHold = undefined;
                hold.deliver();
            },
        };
    }

    /** Real stream backpressure control; terminal signals still come from the sockets. */
    pauseTunnelUpstreamReads(id: number) {
        const tunnel = [...this.tunnels].find(candidate => candidate.id === id);
        if (!tunnel) throw new Error(`No active upstream tunnel ${id}`);
        tunnel.upstream.pause();
        return () => tunnel.upstream.readableLength;
    }

    interruptTunnelClient(id: number) {
        const tunnel = [...this.tunnels].find(candidate => candidate.id === id);
        if (!tunnel || !(tunnel.client instanceof net.Socket)) {
            throw new Error(`No active TCP browser tunnel ${id}`);
        }
        this.recordTransport({ id, kind: "ws-client-reset-request", url: tunnel.url });
        tunnel.client.resetAndDestroy();
    }

    interruptTunnelUpstream(id: number) {
        const tunnel = [...this.tunnels].find(candidate => candidate.id === id);
        if (!tunnel) throw new Error(`No active TCP upstream tunnel ${id}`);
        this.recordTransport({ id, kind: "ws-upstream-reset-request", url: tunnel.url });
        tunnel.upstream.resetAndDestroy();
    }

    interruptUpstreamResponse(id: number) {
        const exchange = [...this.exchanges].find(candidate => candidate.id === id);
        if (!exchange?.upstreamResponse) throw new Error(`No active upstream response for exchange ${id}`);
        exchange.upstreamResponse.destroy(new Error("controlled upstream transport interruption"));
    }

    private recordTransport(event: TransportEvent) {
        this.transportEvents.push(event);
        for (const waiter of [...this.transportWaiters]) waiter(event);
    }

    delayNextSessionBody(): () => void {
        let release!: () => void;
        this.sessionBodyGate = new Promise<void>(resolve => release = resolve);
        this.sessionBodyReached = new Promise<void>(resolve => this.markSessionBodyReached = resolve);
        return release;
    }

    async waitForDelayedSessionBody() {
        if (!this.sessionBodyReached) throw new Error("No delayed session body is configured");
        await this.sessionBodyReached;
    }
    constructor(workerIndex: number) {
        this.backendPort = 17400 + workerIndex * 2;
        this.originPort = this.backendPort + 1;
    }
    get origin() {
        return `http://127.0.0.1:${this.originPort}`;
    }

    // Private fixture admission/storage only. Browser reads still traverse the
    // production session, room authorization, acquisition, and route code.
    async seedProjectDocument(projectId: string, title: string, doc: Y.Doc, admit = true) {
        if (!this.backend) throw new Error("Stack is not running");
        if (admit) await this.backend.directory.ensureDescriptor("local-user", projectId, title);
        await createDocumentStore(this.backend.persistence)(`projects/${projectId}`, doc);
    }

    async readProjectDocument(projectId: string) {
        if (!this.backend) throw new Error("Stack is not running");
        return this.backend.hocuspocus.documents.get(`projects/${projectId}`)
            ?? await createDocumentLoader(this.backend.persistence)(`projects/${projectId}`);
    }

    watchCalendarWrites(projectId: string) {
        if (!this.backend) throw new Error("Stack is not running");
        const config = this.backend.hocuspocus.configuration;
        const observed = new Set<Y.Map<unknown>>();
        let count = 0;
        const changed = () => {
            count++;
        };
        const observe = (doc: Y.Doc) => {
            const calendars = doc.getMap("calendars");
            if (observed.has(calendars)) return;
            observed.add(calendars);
            calendars.observeDeep(changed);
        };
        const existing = this.backend.hocuspocus.documents.get(`projects/${projectId}`);
        if (existing) observe(existing);
        const extension: (typeof config.extensions)[number] = {
            async afterLoadDocument({ documentName, document }) {
                if (documentName === `projects/${projectId}`) observe(document);
            },
        };
        config.extensions.push(extension);
        return {
            get count() {
                return count;
            },
            dispose() {
                for (const calendars of observed) calendars.unobserveDeep(changed);
                config.extensions.splice(config.extensions.indexOf(extension), 1);
            },
        };
    }

    async start() {
        this.stopping = false;
        await this.startBackend();
        await this.startGateway();
    }
    async startGateway() {
        this.gateway = http.createServer((request, response) => this.handle(request, response));
        // A reset can precede HTTP parsing. It nevertheless belongs to this gateway.
        this.gateway.on("connection", socket => socket.on("error", () => socket.destroy()));
        this.gateway.on("upgrade", (request, socket, head) => this.upgrade(request, socket, head));
        await new Promise<void>((resolve, reject) =>
            this.gateway!.listen(this.originPort, "127.0.0.1", resolve).once("error", reject)
        );
    }
    async restart() {
        await this.shutdownBackend();
        await this.startBackend();
    }
    async shutdownBackend() {
        // server.close() otherwise waits for deliberately gated response bodies.
        this.cancelBackendWork();
        await this.backend?.shutdown();
        this.backend = undefined;
    }
    makeDirectoryUnavailable() {
        this.backend?.directory.close();
    }
    async stop() {
        this.stopping = true;
        await this.shutdownBackend();
        const gateway = this.gateway;
        this.gateway = undefined;
        if (gateway) {
            gateway.closeAllConnections();
            await new Promise<void>((resolve, reject) => gateway.close(error => error ? reject(error) : resolve()));
            gateway.removeAllListeners();
        }
        this.sessionBodyGate = undefined;
        fs.rmSync(this.dataDir, { recursive: true, force: true });
    }
    private async startBackend() {
        process.env.OUTLINER_LOCAL_PASSWORD = this.password;
        this.backend = await startOnPremServer(
            loadConfig({
                OUTLINER_DEPLOYMENT_MODE: "onprem",
                OUTLINER_DATA_DIR: this.dataDir,
                OUTLINER_LOCAL_PASSWORD: this.password,
                PORT: String(this.backendPort),
                LOG_LEVEL: "silent",
            }),
        );
    }
    private cancelBackendWork() {
        this.sessionBodyGate = undefined;
        for (const exchange of [...this.exchanges]) this.cancelExchange(exchange, "http-lifecycle-cancel");
        for (const tunnel of [...this.tunnels]) this.closeTunnel(tunnel);
    }
    private cancelExchange(exchange: Exchange, cancellation?: "http-client-abort" | "http-lifecycle-cancel") {
        if (exchange.terminal) return;
        exchange.terminal = true;
        this.exchanges.delete(exchange);
        if (cancellation) this.recordTransport({ id: exchange.id, kind: cancellation, url: exchange.url });
        exchange.upstreamResponse?.destroy();
        exchange.upstreamRequest.destroy();
        if (!exchange.downstreamResponse.destroyed) exchange.downstreamResponse.destroy();
    }
    private completeExchange(exchange: Exchange) {
        if (exchange.terminal) return;
        exchange.terminal = true;
        this.exchanges.delete(exchange);
    }

    private handle(request: http.IncomingMessage, response: http.ServerResponse) {
        if (request.url?.startsWith("/api/")) {
            const upstream = http.request({
                hostname: "127.0.0.1",
                port: this.backendPort,
                path: request.url,
                method: request.method,
                headers: { ...request.headers, host: `127.0.0.1:${this.backendPort}` },
            });
            const exchange: Exchange = {
                id: this.nextTransportId++,
                url: request.url,
                downstreamResponse: response,
                upstreamRequest: upstream,
                terminal: false,
            };
            this.exchanges.add(exchange);
            this.recordTransport({ id: exchange.id, kind: "http-start", url: exchange.url });
            const canceledByClient = () => {
                if (!response.writableFinished) this.cancelExchange(exchange, "http-client-abort");
            };
            request.once("aborted", canceledByClient);
            response.once("close", canceledByClient);
            response.once("finish", () => this.completeExchange(exchange));
            request.once("error", () => this.cancelExchange(exchange));
            response.once("error", () => this.cancelExchange(exchange));
            upstream.once("response", result => {
                if (exchange.terminal) {
                    result.destroy();
                    return;
                }
                exchange.upstreamResponse = result;
                this.recordTransport({ id: exchange.id, kind: "http-headers", url: exchange.url });
                const failedBody = () => {
                    if (!exchange.terminal) {
                        this.recordTransport({ id: exchange.id, kind: "http-upstream-error", url: exchange.url });
                    }
                    if (!exchange.terminal) response.destroy();
                    this.cancelExchange(exchange);
                };
                result.once("error", failedBody);
                result.once("aborted", failedBody);
                response.writeHead(result.statusCode ?? 502, result.headers);
                if (
                    request.method === "GET" && request.url.startsWith("/api/local-auth/session")
                    && this.sessionBodyGate
                ) {
                    // Make the delayed transfer a real post-header transport boundary.
                    response.flushHeaders();
                    const gate = this.sessionBodyGate;
                    this.sessionBodyGate = undefined;
                    this.markSessionBodyReached?.();
                    this.markSessionBodyReached = undefined;
                    void gate.then(() => {
                        if (!exchange.terminal && !response.destroyed) result.pipe(response);
                        else result.destroy();
                    });
                } else result.pipe(response);
            });
            upstream.once("error", () => {
                if (exchange.terminal) return;
                this.recordTransport({ id: exchange.id, kind: "http-upstream-error", url: exchange.url });
                if (!response.headersSent) {
                    response.writeHead(503);
                    response.end("Backend unavailable");
                } else response.destroy();
            });
            request.pipe(upstream);
            return;
        }
        if (new URL(request.url ?? "/", this.origin).pathname.endsWith("/libpg-query.wasm")) {
            response.setHeader("Content-Type", "application/wasm");
            this.pipeFile(
                fs.createReadStream(
                    path.resolve(import.meta.dirname, "../../../shared/node_modules/libpg-query/wasm/libpg-query.wasm"),
                ),
                response,
            );
            return;
        }
        const build = path.resolve(import.meta.dirname, "../../../build");
        const pathname = decodeURIComponent(new URL(request.url ?? "/", this.origin).pathname);
        const candidate = path.join(build, pathname === "/" ? "index.html" : pathname);
        const file = fs.existsSync(candidate) && fs.statSync(candidate).isFile()
            ? candidate
            : path.join(build, "index.html");
        response.setHeader("Content-Type", MIME[path.extname(file)] ?? "application/octet-stream");
        if (file === path.join(build, "index.html") && this.fixtureNavigationLinks.length) {
            const escapeHtml = (value: string) =>
                value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
                    .replaceAll("<", "&lt;");
            const links = this.fixtureNavigationLinks.map(({ href, label }) =>
                `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`
            ).join(" ");
            response.end(
                fs.readFileSync(file, "utf8").replace("</body>",
                    `<nav aria-label="Fixture observation links">${links}</nav></body>`),
            );
            return;
        }
        this.pipeFile(fs.createReadStream(file), response);
    }
    private pipeFile(source: Readable, response: http.ServerResponse) {
        source.once("error", () => response.destroy());
        response.once("error", () => source.destroy());
        response.once("close", () => source.destroy());
        source.pipe(response);
    }
    private upgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer) {
        const upstream = net.connect(this.backendPort, "127.0.0.1");
        const tunnel: Tunnel = {
            id: this.nextTransportId++,
            url: request.url ?? "/",
            client: socket,
            upstream,
            clientDestroyedByCleanup: false,
            upstreamDestroyedByCleanup: false,
            observed: new Set(),
            cleanupScheduled: false,
            socketObservations: [],
            deliveredTerminals: new Set(),
        };
        this.tunnels.add(tunnel);
        const clientClose = () => {
            if (this.stopping || !this.tunnels.has(tunnel)) return;
            // pipe() forwards readable EOF, but not a reset/close without EOF.
            // Forward that transport termination before a callback barrier can
            // hold observer delivery. Keep reading the real backend's response;
            // destroying upstream here would make its terminal signal cleanup-induced.
            if (!upstream.destroyed) {
                // Unpiping a dead destination pauses its source. Drain buffered
                // backend data so its native EOF/close can reach the recorder.
                upstream.unpipe(socket);
                upstream.resume();
                if (!upstream.writableEnded) upstream.end();
            }
            this.deliverTunnelClose(tunnel, "ws-client-close");
        };
        const upstreamClose = () => {
            if (this.stopping || !this.tunnels.has(tunnel)) return;
            // A backend reset also lacks readable EOF. Forward its terminal
            // state to the actual browser before holding observer delivery.
            if (!socket.destroyed && !socket.writableEnded) socket.end();
            this.deliverTunnelClose(tunnel, "ws-upstream-close");
        };
        // Preserve the actual initiating socket event independently of callback
        // delivery and fixture cleanup. Never record headers or socket payloads.
        const observeSocket = (
            side: "client" | "upstream",
            event: "end" | "error" | "close",
            details: { errorCode?: string; hadError?: boolean; } = {},
        ) => {
            if (this.stopping || !this.tunnels.has(tunnel)) return;
            tunnel.socketObservations.push({
                side,
                event,
                ...details,
                clientDestroyed: socket.destroyed,
                upstreamDestroyed: upstream.destroyed,
                clientDestroyedByCleanup: tunnel.clientDestroyedByCleanup,
                upstreamDestroyedByCleanup: tunnel.upstreamDestroyedByCleanup,
            });
            // A terminal error can reach a callback hold before the native
            // close callback. Expose that separate physical observation only
            // after recording it, never from an error or a scheduled turn.
            if (event === "close") {
                this.recordTransport({
                    id: tunnel.id,
                    kind: side === "client" ? "ws-client-socket-close" : "ws-upstream-socket-close",
                    url: tunnel.url,
                });
            }
        };
        socket.once("end", () => observeSocket("client", "end"));
        upstream.once("end", () => observeSocket("upstream", "end"));
        socket.once("error", error => {
            observeSocket("client", "error", { errorCode: (error as NodeJS.ErrnoException).code });
            clientClose();
        });
        socket.once("close", hadError => {
            observeSocket("client", "close", { hadError });
            clientClose();
        });
        upstream.once("error", error => {
            observeSocket("upstream", "error", { errorCode: (error as NodeJS.ErrnoException).code });
            upstreamClose();
        });
        upstream.once("close", hadError => {
            observeSocket("upstream", "close", { hadError });
            upstreamClose();
        });
        upstream.once("connect", () => {
            if (!this.tunnels.has(tunnel) || this.stopping) return this.closeTunnel(tunnel);
            upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`);
            for (const [name, value] of Object.entries(request.headers)) {
                if (value !== undefined) {
                    upstream.write(`${name}: ${Array.isArray(value) ? value.join(", ") : value}\r\n`);
                }
            }
            upstream.write("\r\n");
            if (head.length) upstream.write(head);
            socket.pipe(upstream).pipe(socket);
            upstream.on("data", () => {
                if (this.tunnels.has(tunnel)) {
                    this.recordTransport({ id: tunnel.id, kind: "ws-upstream-data", url: tunnel.url });
                }
            });
            this.recordTransport({ id: tunnel.id, kind: "ws-open", url: tunnel.url });
        });
    }
    private deliverTunnelClose(tunnel: Tunnel, kind: "ws-client-close" | "ws-upstream-close") {
        if (this.stopping || !this.tunnels.has(tunnel)) return;
        const hold = tunnel.callbackHold;
        if (hold?.kind === kind) {
            if (!hold.deliver) {
                hold.deliver = () => this.deliverTunnelClose(tunnel, kind);
                hold.reached();
            }
            return;
        }
        if (tunnel.deliveredTerminals.has(kind)) return;
        const controlledFirst = tunnel.controlledFirstTerminal;
        if (controlledFirst && kind !== controlledFirst && !tunnel.deliveredTerminals.has(controlledFirst)) {
            // Hold callback delivery, not lifecycle observation or cleanup.
            // This callback came from the real socket and is delivered as soon
            // as the requested opposite real callback reaches the gateway.
            tunnel.heldTerminalCallback = kind;
            return;
        }
        tunnel.deliveredTerminals.add(kind);
        this.observeTunnelClose(tunnel, kind);
        if (tunnel.heldTerminalCallback) {
            const held = tunnel.heldTerminalCallback;
            tunnel.heldTerminalCallback = undefined;
            tunnel.deliveredTerminals.add(held);
            this.observeTunnelClose(tunnel, held);
        }
    }
    private observeTunnelClose(tunnel: Tunnel, kind: "ws-client-close" | "ws-upstream-close") {
        const cleanupInduced = kind === "ws-client-close"
            ? tunnel.clientDestroyedByCleanup
            : tunnel.upstreamDestroyedByCleanup;
        if (cleanupInduced || tunnel.observed.has(kind)) return;
        if (!tunnel.observed.has(kind)) {
            tunnel.observed.add(kind);
            this.recordTransport({ id: tunnel.id, kind, url: tunnel.url });
        }
        // Every terminal order requires both independent real callbacks.
        // A single event-loop turn is not a barrier: cleanup can otherwise
        // destroy the peer before its delayed callback becomes observable.
        if (tunnel.observed.size < 2) return;
        if (!tunnel.cleanupScheduled && this.tunnels.has(tunnel)) {
            tunnel.cleanupScheduled = true;
            // A browser close and the resulting backend close can be queued in
            // either order in the same event-loop turn. Give both independent
            // callbacks a chance to be observed before cleanup destroys the
            // opposite socket and makes its callback synthetic.
            setImmediate(() => this.closeTunnel(tunnel));
        }
    }
    private closeTunnel(tunnel: Tunnel) {
        if (!this.tunnels.delete(tunnel)) return;
        if (tunnel.callbackHold) {
            tunnel.callbackHold.deliver = undefined;
            tunnel.callbackHold = undefined;
        }
        tunnel.client.unpipe(tunnel.upstream);
        tunnel.upstream.unpipe(tunnel.client);
        if (!tunnel.client.destroyed) {
            tunnel.clientDestroyedByCleanup = true;
            this.recordTransport({ id: tunnel.id, kind: "ws-client-cleanup-destroy", url: tunnel.url });
            tunnel.client.destroy();
        }
        if (!tunnel.upstream.destroyed) {
            tunnel.upstreamDestroyedByCleanup = true;
            this.recordTransport({ id: tunnel.id, kind: "ws-upstream-cleanup-destroy", url: tunnel.url });
            tunnel.upstream.destroy();
        }
        this.recordTransport({ id: tunnel.id, kind: "ws-cleanup-complete", url: tunnel.url });
    }
}
