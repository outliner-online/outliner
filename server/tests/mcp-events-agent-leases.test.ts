import Database from "better-sqlite3";
import { expect } from "chai";
import express from "express";
import { deleteApp, getApps, initializeApp } from "firebase-admin/app";
import { BaseAuth } from "firebase-admin/auth";
import { DocumentReference, Firestore } from "firebase-admin/firestore";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sinon from "sinon";
import { createMcpRouter } from "../src/mcp/mcp-api.js";
import type { OutlinerReadService } from "../src/mcp/outliner-read-service.js";
import { CredentialEnvelope } from "../src/notifications/credential-envelope.js";
import { NotificationEventsService } from "../src/notifications/mcp-events-service.js";
import { McpLeaseStore } from "../src/notifications/mcp-lease-store.js";
import { signAccessToken } from "../src/oauth/tokens.js";
import { mcpLogger } from "../src/utils/log-manager.js";
import { eventsFixture, held, KEY, receiver, rpc, subscription, tuple } from "./mcp-events-fixture.js";

import { edit, PROJECT, rule, UID, waitFor } from "./notifications/observation-runtime.fixture.js";
import { decryptPush } from "./notifications/web-push-crypto.fixture.js";
import { webPushFixture } from "./notifications/web-push.fixture.js";

describe("agent Events over MCP HTTP and captured HTTPS", () => {
    const ownerUid = UID;
    const incarnation = randomUUID();
    const docs = new Map<string, object>();
    const clientId = "same-client";
    const scope = "outliner.read";
    const sandbox = sinon.createSandbox();
    let firebase: ReturnType<typeof initializeApp> | undefined;
    let ownerActive: () => boolean;
    let directory: string;
    let reopened: Database.Database | undefined;
    let fixture: ReturnType<typeof eventsFixture>;
    let live: Awaited<ReturnType<typeof webPushFixture>> | undefined;
    let events: NotificationEventsService;
    const makeAgent = (agentId: string) => {
        const agentGrant = { agentId, grantId: randomUUID(), ownerUid, approvedGeneration: 1 };
        const grant = { ...agentGrant, incarnation, clientId, scope, revoked: false };
        docs.set(`oauthAgentGrants/${grant.grantId}`, grant);
        docs.set(`agentAccounts/${agentId}`, {
            id: agentId,
            ownerUid,
            incarnation,
            name: "Agent",
            generation: 1,
            state: "active",
        });
        return { grant, bearer: signAccessToken({ uid: agentId, clientId, scope, agentGrant }).token };
    };
    const app = () => express().use(express.json()).use(createMcpRouter(
        {} as OutlinerReadService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        events,
        undefined,
        async () => true,
    ));

    beforeEach(() => {
        docs.clear();
        ownerActive = () => true;
        if (!getApps().length) firebase = initializeApp({ projectId: "demo-events" });
        // In-memory identity backing services keep the real token, grant, owner and dispatch checks offline.
        sandbox.stub(BaseAuth.prototype, "getUser").callsFake(async () =>
            ({ disabled: !ownerActive(), customClaims: { agentOwnerIncarnation: incarnation } }) as never
        );
        sandbox.stub(DocumentReference.prototype, "get").callsFake(async function(this: DocumentReference) {
            return { data: () => docs.get(this.path) } as never;
        });
        sandbox.stub(Firestore.prototype, "runTransaction").callsFake(async operation => operation({
            get: async ref => ({ data: () => docs.get(ref.path) }),
        } as never));
        directory = mkdtempSync(join(tmpdir(), "agent-events-"));
        fixture = eventsFixture(new Database(join(directory, "leases.sqlite")));
        events = fixture.events;
    });
    afterEach(async () => {
        try {
            await events?.close();
            await fixture?.close();
            await live?.close();
            live = undefined;
        } finally {
            reopened?.close();
            reopened = undefined;
            rmSync(directory, { recursive: true, force: true });
            sandbox.restore();
            if (firebase) await deleteApp(firebase);
            firebase = undefined;
        }
    });

    it("persists the exact grant across reopen and rejects cross-grant and stale-ID removals", async () => {
        const agentId = `agent:${"a".repeat(128)}`;
        const original = makeAgent(agentId);
        const otherGrant = makeAgent(agentId);
        const otherAgent = makeAgent(`agent:${"b".repeat(128)}`);
        const subscribe = (bearer: string) => rpc(app(), "events/subscribe", subscription, bearer);
        const remove = (bearer: string, id: string) => rpc(app(), "events/unsubscribe", { ...tuple, id }, bearer);
        const first = (await subscribe(original.bearer)).result.id;
        await events.close();
        fixture.db.close();
        reopened = new Database(join(directory, "leases.sqlite"));
        events = new NotificationEventsService(
            new McpLeaseStore(() => reopened, new CredentialEnvelope(KEY)),
            fixture.runtime,
            fixture.network.sender,
        );
        for (const foreign of [otherGrant, otherAgent]) {
            expect((await subscribe(foreign.bearer)).error.data.code).to.equal("conflict");
            expect((await remove(foreign.bearer, first)).error.data.code).to.equal("conflict");
        }
        expect(fixture.network.bodies).to.have.length(1);
        const replacement = (await subscribe(original.bearer)).result.id;
        expect(replacement).not.to.equal(first);
        expect((await remove(original.bearer, first)).error.data.code).to.equal("conflict");
        expect(events.status(ownerUid).state).to.equal("active");
        expect((await remove(original.bearer, replacement)).result.resultType).to.equal("complete");
        expect(events.status(ownerUid).state).to.equal("disabled");
    });

    it("denies a held verification when the exact grant is revoked and releases its reservation", async () => {
        const agent = makeAgent(`agent:${"a".repeat(128)}`);
        const entered = held(), release = held();
        fixture.network.challengeReply = () => {
            entered.resolve();
            return release.promise;
        };
        const result = rpc(app(), "events/subscribe", subscription, agent.bearer);
        await entered.promise;
        try {
            agent.grant.revoked = true;
        } finally {
            release.resolve();
        }
        const response = await result;
        expect(response.error.data).to.deep.equal({ code: "forbidden" });
        expect(response).not.to.have.property("result");
        expect(events.status(ownerUid).state).to.equal("configured");
    });
    it("keeps the new agent lease when an older same-grant challenge completes last", async () => {
        const { bearer } = makeAgent(`agent:${"a".repeat(128)}`);
        const entered = held(), release = held();
        fixture.network.challengeReply = () => {
            fixture.network.challengeReply = undefined;
            entered.resolve();
            return release.promise;
        };
        const old = rpc(app(), "events/subscribe", subscription, bearer);
        await entered.promise;
        let currentId: string;
        try {
            const current = await rpc(app(), "events/subscribe", subscription, bearer);
            currentId = current.result.id;
            expect(currentId).to.be.a("string");
        } finally {
            release.resolve();
        }
        expect((await old).error.data.code).to.equal("expired");
        expect(fixture.network.bodies[0].headers["x-mcp-subscription-id"]).not.to.equal(currentId);
        const removed = await rpc(app(), "events/unsubscribe", { ...tuple, id: currentId }, bearer);
        expect(removed.result.resultType).to.equal("complete");
    });

    it("denies authority lost before reservation and records an activation whose response is withheld", async () => {
        const agent = makeAgent(`agent:${"a".repeat(128)}`);
        let checks = 0;
        ownerActive = () => ++checks === 1;
        const denied = await rpc(app(), "events/subscribe", subscription, agent.bearer);
        expect(denied.error.data).to.deep.equal({ code: "forbidden" });
        expect(fixture.network.bodies).to.have.length(0);
        expect(events.status(ownerUid).state).to.equal("configured");

        const audit = sandbox.spy(mcpLogger, "info");
        ownerActive = () => events.status(ownerUid).state !== "active";
        const withheld = await rpc(app(), "events/subscribe", subscription, agent.bearer);
        expect(withheld.error.data).to.deep.equal({ code: "forbidden" });
        expect(withheld).not.to.have.property("result");
        expect(events.status(ownerUid).state).to.equal("active");
        expect(
            audit.calledWithMatch({
                event: "mcp_audit",
                tool: "events/subscribe",
                applied: true,
                outcome: "forbidden",
            }),
        ).to.equal(true);
    });

    it("preserves the exact active lease when the owner loses authority after unsubscribe admission", async () => {
        const { bearer } = makeAgent(`agent:${"a".repeat(128)}`);
        const { result: { id } } = await rpc(app(), "events/subscribe", subscription, bearer);
        expect(id).to.be.a("string");
        expect(fixture.store.capture(ownerUid)?.subscriptionId).to.equal(id);

        // Admit the HTTP request, then deny the handler's pre-removal authority check.
        let checks = 0;
        ownerActive = () => ++checks === 1;
        const denied = await rpc(app(), "events/unsubscribe", { ...tuple, id }, bearer);
        expect(checks).to.be.greaterThan(1);
        expect(denied).to.deep.equal({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: "Notification Events forbidden", data: { code: "forbidden" } },
        });
        expect(events.status(ownerUid).state).to.equal("active");
        expect(fixture.store.capture(ownerUid)?.subscriptionId).to.equal(id);
    });

    it("withholds successful unsubscribe after owner authority is lost and audits the committed removal", async () => {
        const { bearer } = makeAgent(`agent:${"a".repeat(128)}`);
        const { result: { id } } = await rpc(app(), "events/subscribe", subscription, bearer);
        expect(id).to.be.a("string");
        expect(fixture.store.capture(ownerUid)?.subscriptionId).to.equal(id);

        const audit = sandbox.spy(mcpLogger, "info");
        ownerActive = () => events.status(ownerUid).state !== "disabled";
        const denied = await rpc(app(), "events/unsubscribe", { ...tuple, id }, bearer);
        expect(denied).to.deep.equal({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: "Notification Events forbidden", data: { code: "forbidden" } },
        });
        expect(events.status(ownerUid).state).to.equal("disabled");
        expect(
            audit.calledWithMatch({
                event: "mcp_audit",
                tool: "events/unsubscribe",
                applied: true,
                outcome: "forbidden",
            }),
        ).to.equal(true);
    });

    it("withholds delivery status and unsubscribe errors after the original owner loses authority", async () => {
        const agent = makeAgent(`agent:${"a".repeat(128)}`);
        const first = await rpc(app(), "events/subscribe", subscription, agent.bearer);
        expect(first.result.id).to.be.a("string");
        let checks = 0;
        ownerActive = () => ++checks === 1;
        const status = await rpc(app(), "tools/call", { name: "get_notification_delivery_status", arguments: {} },
            agent.bearer);
        expect(status.result.isError).to.equal(true);
        expect(JSON.stringify(status)).not.to.match(/expiresAtMs|latestAttempt|subscriptionId/);
        checks = 0;
        ownerActive = () => ++checks < 3;
        const removal = await rpc(app(), "events/unsubscribe", { ...tuple, id: randomUUID() }, agent.bearer);
        expect(removal.error.data).to.deep.equal({ code: "forbidden" });
        expect(events.status(ownerUid).state).to.equal("active");
    });

    it("observes and delivers independently for an agent-only grid and an owner-only grid", async function() {
        this.timeout(60_000);
        const agentId = `agent:${"a".repeat(128)}`;
        const agent = makeAgent(agentId);
        live = await webPushFixture({ captureMcp: false });
        const network = receiver();
        await events.close();
        events = new NotificationEventsService(
            new McpLeaseStore(() => live!.server.persistence!.db, new CredentialEnvelope(KEY)),
            live.runtime,
            network.sender,
        );
        const mobile = await live.enroll();
        const agentOnly = await live.seed();
        const ownerOnly = await live.seed("owner-only");
        await live.seed("neither");
        const both = { mcp: true, mobile: true };
        await live.update([
            { ...rule(), channels: both },
            { ...rule("owner-rule", "owner-only"), channels: both },
            { ...rule("neither-rule", "neither"), channels: both },
        ]);
        live.acl.revokeAll("neither");
        live.acl.revokeAll(PROJECT);
        live.acl.grant("projectUsers", PROJECT, agentId);
        const subscribed = await rpc(app(), "events/subscribe", subscription, agent.bearer);
        expect(subscribed.result.id).to.be.a("string");
        live.runtime.start();
        await waitFor(() => {
            const statuses = live!.runtime.status(ownerUid);
            return statuses.length === 6 && statuses.every(status => {
                const observing = status.ruleId === "owner-rule" && status.channel === "mobile"
                    || status.ruleId === "watch-grid" && status.channel === "mcp";
                return status.state === (observing ? "watching" : "blocked");
            });
        }, 15_000);

        edit(agentOnly.source, "Only the agent sees this");
        edit(ownerOnly.source, "Only the owner sees this");
        const changed = () => network.bodies.filter(entry => entry.body.name);
        await waitFor(() =>
            changed().length === 1 && live!.captured.requests.length === 1
            && live!.runtime.diagnostics().candidates === 0, 15_000);
        expect(live.reads.some(read => read.projectId === "neither")).to.equal(false);
        expect(changed()[0].body.data.projectId).to.equal(PROJECT);
        expect(changed()[0].headers["x-mcp-subscription-id"]).to.equal(subscribed.result.id);
        expect(decryptPush(live.captured.requests[0], mobile).payload.body).to.contain("Only the owner sees this");

        const release = held();
        let started = false;
        network.beforeTls = () => {
            network.beforeTls = undefined;
            started = true;
            return release.promise;
        };
        let beforeReplacement = 0;
        edit(agentOnly.source, "Captured before replacement");
        try {
            await waitFor(() => started, 15_000);
            beforeReplacement = live.reads.filter(read => read.projectId === PROJECT).length;
            const replacement = await rpc(app(), "events/subscribe", subscription, agent.bearer);
            expect(replacement.result.id).not.to.equal(subscribed.result.id);
        } finally {
            release.resolve();
        }
        await waitFor(() =>
            live!.reads.filter(read => read.projectId === PROJECT).length > beforeReplacement
            && live!.runtime.diagnostics().candidates === 0 && live!.runtime.status(ownerUid).some(
                status => status.channel === "mcp" && status.ruleId === "watch-grid" && status.state === "watching",
            ), 15_000);
        expect(changed()).to.have.length(1);

        const continueSend = held();
        let sending = false;
        network.beforeTls = () => {
            network.beforeTls = undefined;
            sending = true;
            return continueSend.promise;
        };
        edit(agentOnly.source, "Membership removed before send");
        try {
            await waitFor(() => sending, 15_000);
            live.acl.revokeAll(PROJECT);
        } finally {
            continueSend.resolve();
        }
        await waitFor(() =>
            live!.runtime.diagnostics().candidates === 0 && live!.runtime.status(ownerUid).some(
                status => status.channel === "mcp" && status.ruleId === "watch-grid" && status.state === "blocked",
            ), 15_000);
        expect(changed()).to.have.length(1);
        expect(live.captured.requests).to.have.length(1);
    });
});
