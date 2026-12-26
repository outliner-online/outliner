import {
    HocuspocusProvider,
    MessageType,
    type onCloseParameters,
    type onMessageParameters,
    type onStatelessParameters,
} from "@hocuspocus/provider";
import { expect } from "chai";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import sinon from "sinon";
import WebSocket from "ws";
import * as Y from "yjs";
import { JournalProvider } from "../../client/src/lib/yjs/journalProvider.js";
import { loadConfig } from "../src/config.js";
import { firebaseState, initializeFirebase } from "../src/firebase-init.js";
import { startServer } from "../src/server.js";
import { change, observePeer, observeWriter } from "./document-journal-fixture.js";
import { waitFor } from "./onprem-production-fixture.js";
import { AclStore } from "./server-create-table-fixture.js";

const productionOrigin = "https://outliner-online.com";
const externalClientIp = "203.0.113.42";

class ProductionOriginWebSocket extends WebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
        super(address, protocols, {
            headers: {
                Origin: productionOrigin,
                "X-Forwarded-For": externalClientIp,
            },
        });
    }
}

const waitForClose = (socket: WebSocket) =>
    new Promise<{ code: number; reason: string; }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for WebSocket rejection")), 8_000);
        socket.once("close", (code, reason) => {
            clearTimeout(timeout);
            resolve({ code, reason: reason.toString() });
        });
        socket.once("error", error => {
            clearTimeout(timeout);
            reject(error);
        });
    });

describe("production WebSocket Origin policy", () => {
    let port: number;
    let dataDir: string;
    const settings = ["DISABLE_PERSISTENCE", "DISABLE_JOB_SCHEDULER", "ALLOW_TEST_ACCESS"] as const;
    const saved = new Map<string, string | undefined>();
    let running: Awaited<ReturnType<typeof startServer>>;
    let checkAccessStub: sinon.SinonStub;
    let verifyTokenStub: sinon.SinonStub;
    const providers: HocuspocusProvider[] = [];

    beforeEach(async () => {
        for (const key of settings) saved.set(key, process.env[key]);
        delete process.env.DISABLE_PERSISTENCE;
        process.env.DISABLE_JOB_SCHEDULER = "true";
        dataDir = await mkdtemp(path.join(process.cwd(), ".ws-origin-"));
        process.env.ALLOW_TEST_ACCESS = "false";
        checkAccessStub = sinon.stub().resolves(false);
        verifyTokenStub = sinon.stub().rejects(new Error("invalid token (test stub)"));

        const config = loadConfig({
            PORT: "0",
            LOG_LEVEL: "silent",
            DATABASE_PATH: dataDir,
            ORIGIN_ALLOWLIST: productionOrigin,
            TRUST_PROXY_HEADERS: "true",
            TRUSTED_PROXY_HOPS: "1",
        });
        running = await startServer(config, undefined, {
            checkContainerAccess: checkAccessStub,
            verifyIdTokenCached: verifyTokenStub,
        });
        if (!running.server.listening) await once(running.server, "listening");
        port = (running.server.address() as { port: number; }).port;
    });

    afterEach(async () => {
        for (const provider of providers.splice(0)) provider.destroy();
        try {
            await running?.shutdown();
        } finally {
            for (const [key, value] of saved) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            sinon.restore();
            if (dataDir) await rm(dataDir, { recursive: true, force: true });
        }
    });

    it("synchronizes the demo room from the allowed production Origin and a non-loopback IP", async () => {
        const createProvider = (document: Y.Doc) => {
            const provider = new HocuspocusProvider({
                url: `ws://127.0.0.1:${port}/projects/demo`,
                name: "projects/demo",
                document,
                token: "1",
                WebSocketPolyfill: ProductionOriginWebSocket,
            });
            providers.push(provider);
            return provider;
        };
        const source = new Y.Doc();
        const replica = new Y.Doc();
        const sourceProvider = createProvider(source);
        const replicaProvider = createProvider(replica);

        await Promise.all([
            new Promise<void>(resolve => sourceProvider.on("synced", () => resolve())),
            new Promise<void>(resolve => replicaProvider.on("synced", () => resolve())),
        ]);
        const synchronized = new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("Timed out waiting for Yjs synchronization")), 8_000);
            replica.on("update", () => {
                if (replica.getMap("origin-policy").get("status") === "synchronized") {
                    clearTimeout(timeout);
                    resolve();
                }
            });
        });
        source.getMap("origin-policy").set("status", "synchronized");
        await synchronized;

        expect(replica.getMap("origin-policy").get("status")).to.equal("synchronized");
        expect(verifyTokenStub.called).to.equal(false);
        expect(checkAccessStub.called).to.equal(false);
    });

    for (
        const [label, origin] of [
            ["an unlisted Origin", "https://untrusted.example"],
            ["a missing Origin", undefined],
        ] as const
    ) {
        it(`rejects ${label} from a non-loopback IP`, async () => {
            const headers: Record<string, string> = { "X-Forwarded-For": externalClientIp };
            if (origin) headers.Origin = origin;
            const socket = new WebSocket(`ws://127.0.0.1:${port}/projects/demo`, { headers });

            expect(await waitForClose(socket)).to.deep.equal({
                code: 4003,
                reason: "ORIGIN_NOT_ALLOWED",
            });
            expect(verifyTokenStub.called).to.equal(false);
            expect(checkAccessStub.called).to.equal(false);
        });
    }

    it("continues into the protected-room authentication gate after allowing the Origin", async () => {
        const document = new Y.Doc();
        const provider = new HocuspocusProvider({
            url: `ws://127.0.0.1:${port}/projects/protected`,
            name: "projects/protected",
            document,
            token: "invalid-token",
            WebSocketPolyfill: ProductionOriginWebSocket,
        });
        providers.push(provider);

        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("Timed out waiting for authentication rejection")),
                8_000);
            provider.on("authenticated", () => {
                clearTimeout(timeout);
                reject(new Error("Invalid token authenticated after passing the Origin check"));
            });
            provider.on("authenticationFailed", () => {
                clearTimeout(timeout);
                resolve();
            });
        });

        // In a focused run Firebase is deliberately uninitialized, while the complete
        // server suite has already initialized it. Either existing authentication gate
        // must reject before authorization; when verification is reached it must receive
        // the invalid token supplied by this client.
        if (verifyTokenStub.called) {
            expect(verifyTokenStub.calledOnceWith("invalid-token")).to.equal(true);
        }
        expect(checkAccessStub.called).to.equal(false);
    });

    it("REQ-002 denies a private cloud write after revocation on the authenticated socket", async () => {
        // A focused run still needs the cloud onAuthenticate readiness gate.
        // Initialize Admin in emulator mode without development seeding or external services.
        if (firebaseState !== "ready") {
            const env = process.env;
            try {
                process.env = {
                    ...env,
                    USE_FIREBASE_EMULATOR: "true",
                    FIREBASE_PROJECT_ID: "demo-cloud-revocation",
                    FIREBASE_ADMIN_SDK_PATH: "",
                    FIREBASE_PRIVATE_KEY: "",
                    FIREBASE_AUTH_EMULATOR_HOST: "",
                    FIRESTORE_EMULATOR_HOST: "",
                    FIREBASE_EMULATOR_HOST: "",
                    MCP_DIAGNOSTIC_INVOKER: "true",
                };
                await initializeFirebase();
            } finally {
                process.env = env;
            }
        }
        const project = "private-revocation";
        const room = `projects/${project}`;
        const acl = new AclStore();
        for (const uid of ["writer", "peer"]) {
            verifyTokenStub.withArgs(`fixture-${uid}`).resolves({ uid });
            acl.grant("projectUsers", project, uid);
        }
        // Delegate every decision to the production ACL reader over fixture membership.
        checkAccessStub.callsFake(acl.checkAccess);
        const options = {
            url: `ws://127.0.0.1:${port}/${room}`,
            name: room,
            WebSocketPolyfill: ProductionOriginWebSocket,
        };
        const writer = new JournalProvider({ ...options, token: "fixture-writer" });
        const peer = new HocuspocusProvider({ ...options, token: "fixture-peer" });
        providers.push(writer, peer);
        await Promise.all([writer, peer].map(async provider => {
            await waitFor(provider, "synced");
            if (provider.hasUnsyncedChanges) await waitFor(provider, "unsyncedChanges");
        }));
        expect(verifyTokenStub.args).to.have.deep.members([["fixture-writer"], ["fixture-peer"]]);
        verifyTokenStub.resetHistory();
        const socket = writer.configuration.websocketProvider.webSocket;
        const authority = running.hocuspocus.documents.get(room)!;
        const records = () => running.persistence!.readJournal(project, room).records;
        const page = writer.document.getText("page");
        const peerPage = peer.document.getText("page");
        const { deliveries, effects } = observePeer(peer, peerPage, records);
        const sent = observeWriter(writer);
        const acknowledgments: string[] = [];
        const syncStatuses: number[] = [];
        writer.on("stateless", ({ payload }: onStatelessParameters) => acknowledgments.push(payload));
        writer.on("message", ({ message }: onMessageParameters) => {
            message.readVarString();
            if (message.readVarUint() === MessageType.SyncStatus) syncStatuses.push(message.readVarUint());
        });

        // Both initial handshakes are complete. Count only the checks caused by each edit.
        checkAccessStub.resetHistory();
        const published = new Promise<void>(resolve => peer.document.once("update", () => resolve()));
        const accepted = change(writer.document, () => page.insert(0, "granted"));
        await Promise.all([published, waitFor(writer, "unsyncedChanges")]);
        expect(writer.hasUnsyncedChanges).to.equal(false);
        expect(checkAccessStub.calledOnceWithExactly("writer", project)).to.equal(true);
        expect(await checkAccessStub.firstCall.returnValue).to.equal(true);
        const before = records();
        expect(before).to.have.length(1);
        expect(before[0]).to.include({ principal: "writer", submissionId: sent()[0].submissionId });
        expect(Buffer.from(before[0].update)).to.deep.equal(Buffer.from(accepted));
        const acceptedAck = `outliner:submission-accepted:${before[0].submissionId}`;
        expect(acknowledgments).to.deep.equal([acceptedAck]);
        expect(syncStatuses).to.deep.equal([1]);
        expect(peerPage.toString()).to.equal("granted");
        expect(authority.getText("page").toString()).to.equal("granted");
        const state = Y.encodeStateAsUpdate(authority);

        acl.docs.set(`projectUsers/${project}`, { accessibleUserIds: ["peer"] });
        checkAccessStub.resetHistory();
        expect(socket?.readyState).to.equal(WebSocket.OPEN);
        expect(writer.isAuthenticated).to.equal(true);
        const denied = new Promise<string>(resolve => {
            writer.on("close", ({ event }: onCloseParameters) => resolve(event.reason));
        });
        const refused = change(writer.document, () => page.insert(page.length, "-revoked"));
        expect(await denied).to.equal("FORBIDDEN");
        expect(writer.configuration.websocketProvider.webSocket).to.equal(socket);
        expect(verifyTokenStub.called).to.equal(false);
        expect(checkAccessStub.calledOnceWithExactly("writer", project)).to.equal(true);
        expect(await checkAccessStub.firstCall.returnValue).to.equal(false);
        expect(sent()).to.have.length(2);
        expect(sent()[1].bytes).to.deep.equal(Buffer.from(refused));

        // Drain queued publications through an authorized round trip on the peer socket.
        authority.flush();
        peer.forceSync();
        await waitFor(peer, "unsyncedChanges");
        expect(peer.hasUnsyncedChanges).to.equal(false);
        expect(checkAccessStub.lastCall.args).to.deep.equal(["peer", project]);
        expect(await checkAccessStub.lastCall.returnValue).to.equal(true);
        expect(records()).to.deep.equal(before);
        expect(Y.encodeStateAsUpdate(authority)).to.deep.equal(state);
        expect(Y.encodeStateAsUpdate(peer.document)).to.deep.equal(state);
        expect(deliveries).to.deep.equal([{ text: "granted", journal: before }]);
        expect(effects).to.deep.equal([{ text: "granted", journal: before }]);
        expect(acknowledgments).to.deep.equal([acceptedAck]);
        expect(syncStatuses).to.deep.equal([1]);
        expect(writer.hasUnsyncedChanges).to.equal(true);
    });
});
