import { expect } from "chai";
import express from "express";
import { type App, deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import jwt from "jsonwebtoken";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { createAgentRouter } from "../../src/agent-accounts.js";

describe("OAuth agent grants through Firebase and Firestore", function() {
    this.timeout(60000);
    let firebase: App;
    let isolated: express.Express, legacy: express.Express;
    let client_id: string, idToken: string, ownerUid: string, agentId: string, foreign: string;
    const redirect_uri = "https://example.org/callback";
    const code_verifier = randomBytes(32).toString("base64url");
    const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
    const query = () => ({
        client_id,
        redirect_uri,
        code_challenge,
        code_challenge_method: "S256",
        response_type: "code",
        scope: "outliner.read unsupported",
    });
    async function enroll() {
        const sub = randomUUID();
        async function login() {
            const response = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST
                + "/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    requestUri: "http://localhost",
                    returnSecureToken: true,
                    postBody: new URLSearchParams({
                        providerId: "google.com",
                        id_token: JSON.stringify({ sub, email: sub + "@example.org", email_verified: true }),
                    }).toString(),
                }),
            });
            expect(response.status).to.equal(200);
            return (await response.json()).idToken;
        }
        await request(legacy).post("/api/agents/enroll").auth(await login(), { type: "bearer" }).expect(204);
        const token = await login();
        const result = await request(legacy).post("/api/agents").auth(token, { type: "bearer" }).send({
            name: "Assistant",
        }).expect(201);
        return { token, id: result.body.id, uid: result.body.ownerUid };
    }
    before(async () => {
        for (const host of [process.env.FIREBASE_AUTH_EMULATOR_HOST, process.env.FIRESTORE_EMULATOR_HOST]) {
            expect(host).to.match(/^127\.0\.0\.1:\d+$/);
        }
        process.env.GCLOUD_PROJECT ??= "demo-agent-6217";
        firebase = initializeApp({ projectId: process.env.GCLOUD_PROJECT });
        const { createOAuthRouter } = await import("../../src/oauth/oauth-api.js");
        // The cached websocket verifier rejects unsigned emulator tokens. Use Firebase Admin directly.
        legacy = express().use(express.json()).use("/api/agents", createAgentRouter()).use(
            createOAuthRouter({ verifyIdTokenCached: token => getAuth().verifyIdToken(token) }),
        );
        isolated = express().use(express.json()).use(createOAuthRouter({ isolatedAgentValidation: true }));
        const registered = await request(legacy).post("/oauth/register").send({ redirect_uris: [redirect_uri] }).expect(
            201,
        );
        client_id = registered.body.client_id;
        ({ token: idToken, uid: ownerUid, id: agentId } = await enroll());
        foreign = (await enroll()).id;
    });
    after(async () => {
        if (firebase) await deleteApp(firebase);
    });
    async function callback(app: express.Express, selection: object, status = 200, token = idToken) {
        const page = await request(app).get("/oauth/authorize").query(query()).expect(200);
        const requestId = page.text.match(/requestId: "([^"]+)"/)![1];
        const response = await request(app).post("/oauth/authorize/callback").send({
            requestId,
            idToken: token,
            ...selection,
        }).expect(status);
        if (status !== 200) {
            expect(response.body).not.to.have.property("redirectTo");
            return;
        }
        return new URL(response.body.redirectTo).searchParams.get("code");
    }
    const exchange = (app: express.Express, code: unknown, extra = {}) =>
        request(app).post("/oauth/token").type("form")
            .send({ grant_type: "authorization_code", code, client_id, redirect_uri, code_verifier, ...extra });
    const refresh = (app: express.Express, refresh_token: string, extra = {}) =>
        request(app).post("/oauth/token").type("form")
            .send({ grant_type: "refresh_token", refresh_token, client_id, ...extra });
    const transition = (state: string) =>
        request(legacy).patch("/api/agents/" + agentId).auth(idToken, { type: "bearer" }).send({ state }).expect(200);

    it("requires current Google owner approval and retains redirect and PKCE checks", async () => {
        await callback(isolated, { agentId }, 401, "invalid");
        await callback(isolated, { agentId: foreign, ownerUid }, 403);
        await transition("suspended");
        await callback(isolated, { agentId }, 403);
        await transition("active");
        for (const extra of [{ code_verifier: "x".repeat(43) }, { redirect_uri: redirect_uri + "/other" }, {
            client_id: "other",
        }]) {
            await exchange(isolated, await callback(isolated, { agentId }), extra).expect(400);
        }
    });

    it("snapshots distinct grants before generation changes and rotates once without identity or scope substitution", async () => {
        const { getOAuthSigningSecret, getOAuthIssuer } = await import("../../src/oauth/config.js");
        const change = async () => {
            await transition("suspended");
            return (await transition("active")).body.generation;
        };
        const approvedGeneration = await change();
        const spoof = {
            agentId: foreign,
            ownerUid: "other",
            grantId: randomUUID(),
            approvedGeneration: 99,
            scope: "outliner.write",
        };
        const codes = await Promise.all([callback(isolated, { ...spoof, agentId }), callback(isolated, { agentId })]);
        await change();
        const grants: { id: string; refreshToken: string; }[] = [];
        const verify = async (body: { access_token: string; refresh_token: string; scope: string; }) => {
            const claims = jwt.verify(body.access_token, getOAuthSigningSecret(), {
                issuer: getOAuthIssuer(),
                audience: getOAuthIssuer(),
                algorithms: ["HS256"],
            }) as jwt.JwtPayload;
            expect(claims).to.include({ sub: agentId, client_id, scope: "outliner.read" });
            expect(body.scope).to.equal("outliner.read");
            const { grantId } = claims.agentGrant;
            expect(grantId).to.be.a("string").and.not.equal(spoof.grantId);
            expect(claims.agentGrant).to.deep.equal({ agentId, ownerUid, grantId, approvedGeneration });
            const hash = createHash("sha256").update(body.refresh_token).digest("hex");
            const records = await getFirestore().collection("oauthRefreshTokens").where("tokenHash", "==", hash).get();
            expect(records.docs[0].data().agentGrant).to.deep.equal(claims.agentGrant);
            return grantId;
        };
        for (const code of codes) {
            const attempts = await Promise.all([exchange(isolated, code, spoof), exchange(isolated, code, spoof)]);
            expect(attempts.map(r => r.status).sort()).to.deep.equal([200, 400]);
            const issued = attempts.find(r => r.status === 200)!;
            await exchange(isolated, code).expect(400);
            const id = await verify(issued.body);
            grants.push({ id, refreshToken: issued.body.refresh_token });
        }
        expect(new Set(grants.map(grant => grant.id)).size).to.equal(2);

        // Issuing a second grant for the same agent must leave the first usable.
        for (const { id, refreshToken } of grants) {
            const rotate = () => refresh(isolated, refreshToken, spoof);
            const results = await Promise.all([rotate(), rotate()]);
            expect(results.map(r => r.status).sort()).to.deep.equal([200, 400]);
            const rotated = results.find(r => r.status === 200)!.body;
            expect(rotated.refresh_token).not.to.equal(refreshToken);
            expect(await verify(rotated)).to.equal(id);
            await refresh(isolated, refreshToken).expect(400);
        }
    });

    it("keeps legacy approval, exchange, refresh, project tools, settings and Events human-only", async () => {
        const { preparedFixture } = await import("../mcp-events-prepared-fixture.js");
        const { eventsFixture, rpc, subscription } = await import("../mcp-events-fixture.js");
        await request(legacy).get("/oauth/authorize").query({ ...query(), agent_id: agentId }).expect(400);
        await callback(legacy, { agentId }, 400);
        await callback(legacy, { agent_id: agentId }, 400);
        await exchange(legacy, await callback(isolated, { agentId })).expect(400);
        const agent = (await exchange(isolated, await callback(isolated, { agentId })).expect(200)).body;
        await refresh(legacy, agent.refresh_token).expect(400);
        const humanCode = await callback(legacy, {});
        await exchange(legacy, await callback(legacy, {}), { agentId }).expect(400);
        const human = (await exchange(legacy, humanCode).expect(200)).body;
        const second = (await exchange(legacy, await callback(legacy, {})).expect(200)).body;
        await refresh(legacy, second.refresh_token, { agent_id: agentId }).expect(400);
        const bearer = (await refresh(legacy, human.refresh_token).expect(200)).body.access_token;
        const f = eventsFixture();
        try {
            const settings = { name: "get_notification_settings", arguments: {} };
            for (
                const [method, params] of [
                    ["tools/call", { name: "search_items", arguments: { projectId: "private", query: "text" } }],
                    ["tools/call", settings],
                    ["events/subscribe", subscription],
                ] as const
            ) {
                await request(f.app).post("/mcp").auth(agent.access_token, { type: "bearer" }).send({
                    jsonrpc: "2.0",
                    id: 1,
                    method,
                    params,
                }).expect(401);
            }
            expect(f.network.bodies).to.have.length(0);
            for (const uid of [ownerUid, agentId]) {
                expect(f.store.capture(uid)).to.equal(undefined);
                const change = preparedFixture(uid);
                await f.events.deliver(change.prepared);
                expect(change.settled).to.deep.equal([{ initiated: false, outcome: "no_destination" }]);
            }
            expect(f.network.bodies).to.have.length(0);
            expect((await rpc(f.app, "tools/call", settings, bearer)).result.structuredContent).to.deep.equal(
                f.settings.get(ownerUid),
            );
            const subscribed = await rpc(f.app, "events/subscribe", subscription, bearer);
            expect(f.store.capture(ownerUid)!.subscriptionId).to.equal(subscribed.result.id);
            expect(f.network.bodies).to.have.length(1);
            const change = preparedFixture(ownerUid);
            await f.events.deliver(change.prepared);
            expect(change.settled).to.deep.equal([{ initiated: true, outcome: "accepted" }]);
            expect(f.network.bodies[1].body.name).to.equal("outliner.changed");
        } finally {
            await f.close();
        }
    });
});
