import { expect } from "chai";
import express from "express";
import { type App, deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { Firestore, getFirestore, type Transaction } from "firebase-admin/firestore";
import jwt from "jsonwebtoken";
import { type ChildProcess, fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import sinon from "sinon";
import request from "supertest";
import { createAgentRouter } from "../../src/agent-accounts.js";

describe("OAuth agent grants through Firebase and Firestore", function() {
    this.timeout(60000);
    let firebase: App;
    let isolated: express.Express, legacy: express.Express;
    let client_id: string, idToken: string, ownerUid: string, agentId: string, foreign: string, foreignToken: string;
    const redirect_uri = "https://example.org/callback";
    const code_verifier = randomBytes(32).toString("base64url");
    const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
    const query = (scope = "outliner.read unsupported") => ({
        client_id,
        redirect_uri,
        code_challenge,
        code_challenge_method: "S256",
        response_type: "code",
        scope,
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
        return { token, id: result.body.id, uid: result.body.ownerUid, login };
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
        const registered = await request(legacy).post("/oauth/register").send({
            redirect_uris: [redirect_uri],
            client_name: "Example client",
        }).expect(
            201,
        );
        client_id = registered.body.client_id;
        ({ token: idToken, uid: ownerUid, id: agentId } = await enroll());
        ({ id: foreign, token: foreignToken } = await enroll());
    });
    after(async () => {
        if (firebase) await deleteApp(firebase);
    });
    async function callback(app: express.Express, selection: object, status = 200, token = idToken, scope?: string) {
        const page = await request(app).get("/oauth/authorize").query(query(scope)).expect(200);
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
        await change();
        const spoof = {
            agentId: foreign,
            ownerUid: "other",
            grantId: randomUUID(),
            approvedGeneration: 99,
            scope: "outliner.write",
        };
        const stale = await callback(isolated, { agentId });
        const approvedGeneration = await change();
        await exchange(isolated, stale).expect(400);
        const codes = await Promise.all([callback(isolated, { ...spoof, agentId }), callback(isolated, { agentId })]);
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

    const path = "/api/agents/grants";
    const grantId = (body: { access_token: string; }) =>
        (jwt.decode(body.access_token) as jwt.JwtPayload).agentGrant.grantId as string;
    const issue = async (token = idToken, id = agentId) =>
        (await exchange(isolated, await callback(isolated, { agentId: id }, 200, token)).expect(200)).body;
    const manage = (method: "get" | "delete", id = "", token = idToken, app = legacy) =>
        request(app)[method](path + (id ? "/" + id : "")).auth(token, { type: "bearer" });
    const assertDenied = async (token: string) => {
        const { verifyAgentAccessToken } = await import("../../src/oauth/tokens.js");
        const result = await verifyAgentAccessToken(token).catch(error => error);
        expect(result).to.have.property("message", "Agent authorization is unavailable");
    };

    for (const change of ["competing record", "schema change"] as const) {
        it(`rejects an agent Table INSERT validated before a ${change}`, async () => {
            const { rm } = await import("node:fs/promises");
            const { loadConfig } = await import("../../src/config.js");
            const { startServer } = await import("../../src/server.js");
            const { OutlinerRelationService } = await import("../../src/mcp/relation-service.js");
            const { deferred, rpcClient } = await import("../mcp-create-table-fixture.js");
            const { seedProject, startFixture, stopTestServer, tempDir, withRoom } = await import(
                "../server-create-table-fixture.js"
            );
            const projectId = "agent-" + randomUUID();
            const room = `projects/${projectId}/tables/table-existing`;
            const acl = getFirestore().collection("projectUsers").doc(projectId);
            const dir = tempDir();
            const server = await startFixture(() =>
                startServer(loadConfig({ PORT: "0", LOG_LEVEL: "silent", DATABASE_PATH: dir }), undefined, {
                    isolatedAgentMcp: true,
                })
            );
            try {
                await acl.set({ accessibleUserIds: [agentId], title: "Project " + projectId });
                await seedProject(server.hocuspocus, projectId);
                const code = await callback(isolated, { agentId }, 200, idToken, "outliner.read outliner.write");
                const bearer = (await exchange(isolated, code).expect(200)).body.access_token;
                const mcp = rpcClient(server.server);
                const insert = (id: string) =>
                    mcp.call("write_relation", {
                        projectId,
                        relation: "existing_table",
                        write: { op: "INSERT", values: { id, label: "unique" } },
                    }, { bearer });
                await withRoom(server.hocuspocus, room, doc => {
                    const schema = doc.getText("schema");
                    schema.insert(schema.length - 1, ", label TEXT UNIQUE");
                });
                const reached = deferred();
                const release = deferred();
                const prototype = OutlinerRelationService.prototype as unknown as {
                    validateTableWrite: OutlinerRelationService["validateTableWrite"];
                };
                const validate = prototype.validateTableWrite;
                const gate = sinon.stub(prototype, "validateTableWrite").callsFake(async function(
                    this: OutlinerRelationService,
                    ...args: Parameters<typeof validate>
                ) {
                    const result = await validate.apply(this, args);
                    if (args[5] === "stale") {
                        reached.resolve();
                        await release.promise;
                    }
                    return result;
                });
                const pending = insert("stale");
                try {
                    await Promise.race([
                        reached.promise,
                        pending.then(() => {
                            throw Error("INSERT did not reach the SQL validation gate");
                        }),
                    ]);
                    if (change === "competing record") {
                        expect((await insert("winner")).payload).to.include({ applied: true });
                    } else {
                        await withRoom(server.hocuspocus, room, doc => {
                            const schema = doc.getText("schema");
                            schema.insert(schema.length - 1, ", CHECK (label <> 'unique')");
                        });
                    }
                } finally {
                    gate.restore();
                    release.resolve();
                }
                expect((await pending).payload).to.include({ code: "stale_revision" });
                const { payload } = await mcp.call("query_sql", {
                    projectId,
                    sql: "SELECT id, label FROM existing_table ORDER BY id",
                }, { bearer });
                expect(payload.rows).to.deep.equal(change === "competing record"
                    ? [{ id: "winner", label: "unique" }]
                    : []);
            } finally {
                await stopTestServer(server);
                await acl.delete();
                await rm(dir, { recursive: true, force: true });
            }
        });
    }

    it("audits durable Table preparation without publication when the admitting grant is revoked", async () => {
        const { readFile, rm } = await import("node:fs/promises");
        const { loadConfig } = await import("../../src/config.js");
        const { createDocumentLoader } = await import("../../src/persistence.js");
        const { startServer } = await import("../../src/server.js");
        const { OutlinerTableCreationService } = await import("../../src/mcp/table-creation.js");
        const { mcpLogPath } = await import("../../src/utils/log-manager.js");
        const { rpcClient } = await import("../mcp-create-table-fixture.js");
        const { acquireMcpLogDestination } = await import("../mcp-log-destination-fixture.js");
        const { seedProject, startFixture, stopTestServer, tempDir } = await import(
            "../server-create-table-fixture.js"
        );
        const projectId = "agent-" + randomUUID();
        const projectRoom = `projects/${projectId}`;
        const acl = getFirestore().collection("projectUsers").doc(projectId);
        const dir = tempDir();
        const server = await startFixture(() =>
            startServer(loadConfig({ PORT: "0", LOG_LEVEL: "silent", DATABASE_PATH: dir }), undefined, {
                isolatedAgentMcp: true,
            })
        );
        const audit = await acquireMcpLogDestination();
        try {
            await acl.set({ accessibleUserIds: [agentId], title: "Project " + projectId });
            await seedProject(server.hocuspocus, projectId);
            const code = await callback(isolated, { agentId }, 200, idToken, "outliner.read outliner.write");
            const admitted = (await exchange(isolated, code).expect(200)).body;
            const readDocument = createDocumentLoader(server.persistence!);
            const requestId = randomUUID();
            const schemaSql = "CREATE TABLE candidate (id TEXT)";
            const prototype = OutlinerTableCreationService.prototype as unknown as {
                authorize: OutlinerTableCreationService["authorize"];
            };
            const authorize = prototype.authorize;
            const rooms = sinon.spy(server.hocuspocus, "openDirectConnection");
            let preparedRoom: string | undefined;
            const gate = sinon.stub(prototype, "authorize").callsFake(async function(
                this: OutlinerTableCreationService,
                ...args: Parameters<typeof authorize>
            ) {
                const room = rooms.args.map(([name]) => name).find(name => name.startsWith(projectRoom + "/tables/"));
                if (room && !preparedRoom) {
                    const stored = await readDocument(room);
                    if (stored?.getText("schema").toString() === schemaSql) {
                        preparedRoom = room;
                        await manage("delete", grantId(admitted)).expect(204);
                    }
                }
                return authorize.apply(this, args);
            });
            try {
                const { payload } = await rpcClient(server.server).call("create_table", {
                    projectId,
                    name: "Candidate",
                    schemaSql,
                    operationId: randomUUID(),
                }, { bearer: admitted.access_token, requestId });
                expect(payload).to.deep.equal({ code: "forbidden", error: "Project is inaccessible", requestId });
            } finally {
                gate.restore();
                rooms.restore();
            }
            expect(preparedRoom).to.be.a("string");
            const tableId = preparedRoom!.split("/").at(-1)!;
            const storedProject = await readDocument(projectRoom);
            expect(storedProject!.getMap("yjsTables").has(tableId)).to.equal(false);
            expect((await readDocument(preparedRoom!))!.getText("schema").toString()).to.equal(schemaSql);
            await audit.wait();
            const records = (await readFile(mcpLogPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
            expect(records.find(row => row.event === "mcp_audit" && row.requestId === requestId)).to.include({
                outcome: "forbidden",
                applied: false,
                replayed: false,
                creationOutcome: "not_created",
                tablePreparation: "stored",
                entity: `table:${tableId}`,
            });
        } finally {
            audit.release();
            await stopTestServer(server);
            await acl.delete();
            await rm(dir, { recursive: true, force: true });
        }
    });

    const effectRaces = (["write_relation", "update_table_records", "update_schedule_rule"] as const)
        .flatMap(tool => (["membership removal", "grant revocation"] as const).map(loss => ({ tool, loss })));
    for (const { tool, loss } of effectRaces) {
        it(`denies ${tool} effects after ${loss} during preparation`, async () => {
            const { rm } = await import("node:fs/promises");
            const Y = await import("yjs");
            const { loadConfig } = await import("../../src/config.js");
            const { startServer } = await import("../../src/server.js");
            const { OutlinerRelationService } = await import("../../src/mcp/relation-service.js");
            const { deferred, rpcClient } = await import("../mcp-create-table-fixture.js");
            const { seedProject, startFixture, stopTestServer, tempDir, withRoom } = await import(
                "../server-create-table-fixture.js"
            );

            const projectId = "agent-" + randomUUID();
            const projectRoom = `projects/${projectId}`;
            const tableId = "table-existing";
            const tableRoom = `${projectRoom}/tables/${tableId}`;
            const acl = getFirestore().collection("projectUsers").doc(projectId);
            const dir = tempDir();
            const server = await startFixture(() =>
                startServer(loadConfig({ PORT: "0", LOG_LEVEL: "silent", DATABASE_PATH: dir }), undefined, {
                    isolatedAgentMcp: true,
                })
            );
            try {
                const grant = async () => {
                    const code = await callback(isolated, { agentId }, 200, idToken, "outliner.read outliner.write");
                    return (await exchange(isolated, code).expect(200)).body;
                };
                const admitted = await grant();
                const replacement = await grant();
                const call = (name: string, args: object, bearer = replacement.access_token, requestId?: string) =>
                    rpcClient(server.server).call(name, { projectId, ...args }, { bearer, requestId });
                const membership = { accessibleUserIds: [agentId], title: "Project " + projectId };
                await acl.set(membership);
                await seedProject(server.hocuspocus, projectId);

                const getTable = async () => (await call("get_table", { tableId })).payload;
                const getRows = () => withRoom(server.hocuspocus, tableRoom, doc => doc.getMap("data").toJSON());
                const ruleId = "daily";
                const originalSql = "INSERT INTO existing_table (id) VALUES ('original') RETURNING *";
                const sql = "INSERT INTO existing_table (id) VALUES ('changed') RETURNING *";
                const getRule = async () => (await call("get_schedule", { ruleId })).payload;
                const insert = (id: string, values: Record<string, string> = {}) => ({
                    relation: "existing_table",
                    write: { op: "INSERT", values: { id, ...values } },
                });

                let args: object;
                let assertUnchanged: () => Promise<void>;
                let assertChanged: () => Promise<void>;
                switch (tool) {
                    case "write_relation": {
                        args = insert("new");
                        const before = await getTable();
                        expect(before).to.include({ recordCount: 0 });
                        assertUnchanged = async () => {
                            expect(await getRows()).to.deep.equal({});
                            expect(await getTable()).to.include({ revision: before.revision, recordCount: 0 });
                        };
                        assertChanged = async () => {
                            expect(await getRows()).to.deep.equal({ new: { id: "new" } });
                        };
                        break;
                    }
                    case "update_table_records": {
                        await withRoom(server.hocuspocus, tableRoom, doc => {
                            const schema = doc.getText("schema");
                            schema.insert(schema.length - 1, ", label TEXT");
                        });
                        for (const id of ["first", "second"]) {
                            expect((await call("write_relation", insert(id, { label: "before" }))).payload)
                                .to.include({ applied: true });
                        }
                        const before = await getTable();
                        expect(before).to.include({ recordCount: 2 });
                        args = {
                            tableId,
                            expectedRevision: before.revision,
                            changes: ["first", "second"].map(recordId => ({ recordId, values: { label: "after" } })),
                        };
                        assertUnchanged = async () => {
                            expect(await getRows()).to.deep.equal({
                                first: { id: "first", label: "before" },
                                second: { id: "second", label: "before" },
                            });
                            expect(await getTable()).to.include({ revision: before.revision, recordCount: 2 });
                        };
                        assertChanged = async () => {
                            expect(await getRows()).to.deep.equal({
                                first: { id: "first", label: "after" },
                                second: { id: "second", label: "after" },
                            });
                        };
                        break;
                    }
                    case "update_schedule_rule": {
                        await withRoom(server.hocuspocus, projectRoom, doc => {
                            const rule = new Y.Map<unknown>();
                            for (const [key, value] of Object.entries({
                                name: "Daily",
                                targetTableId: tableId,
                                sql: originalSql,
                                rrule: "FREQ=DAILY",
                                dtstart: "2099-01-01T09:00:00",
                                timezone: "UTC",
                                enabled: false,
                                catchUp: false,
                            })) rule.set(key, value);
                            doc.getMap("schedules").set(ruleId, rule);
                        });
                        const before = await getRule();
                        expect(before.stored).to.include({ sql: originalSql });
                        args = { ruleId, expectedRevision: before.revision, changes: { sql } };
                        assertUnchanged = async () => {
                            const rule = await getRule();
                            expect(rule.revision).to.equal(before.revision);
                            expect(rule.stored).to.deep.equal(before.stored);
                        };
                        assertChanged = async () => {
                            const rule = await getRule();
                            expect(rule.stored).to.include({ sql });
                            expect(rule.revision).not.to.equal(before.revision);
                        };
                        break;
                    }
                }

                const reached = deferred();
                const release = deferred();
                const pause = async () => {
                    reached.resolve();
                    await release.promise;
                };
                // Hold the real validation results at their last awaited boundary.
                // An authorization check during room opening would be too early.
                const relation = OutlinerRelationService.prototype as unknown as {
                    validateTableWrite: OutlinerRelationService["validateTableWrite"];
                    materializeRecordErrors: OutlinerRelationService["materializeRecordErrors"];
                    previewScheduleRule: OutlinerRelationService["previewScheduleRule"];
                };
                const { validateTableWrite, materializeRecordErrors, previewScheduleRule } = relation;
                let gate: { restore(): void; };
                switch (tool) {
                    case "write_relation":
                        gate = sinon.stub(relation, "validateTableWrite").callsFake(async function(
                            this: OutlinerRelationService,
                            ...params: Parameters<typeof validateTableWrite>
                        ) {
                            const result = await validateTableWrite.apply(this, params);
                            if (params[0] === projectId) await pause();
                            return result;
                        });
                        break;
                    case "update_table_records":
                        gate = sinon.stub(relation, "materializeRecordErrors").callsFake(async function(
                            this: OutlinerRelationService,
                            ...params: Parameters<typeof materializeRecordErrors>
                        ) {
                            const result = await materializeRecordErrors.apply(this, params);
                            if (params[1] === "existing_table" && params[3].get("second")?.label === "after") {
                                await pause();
                            }
                            return result;
                        });
                        break;
                    case "update_schedule_rule":
                        gate = sinon.stub(relation, "previewScheduleRule").callsFake(async function(
                            this: OutlinerRelationService,
                            ...params: Parameters<typeof previewScheduleRule>
                        ) {
                            const result = await previewScheduleRule.apply(this, params);
                            if (params[1] === projectId && params[2].sql === sql) await pause();
                            return result;
                        });
                        break;
                }
                const requestId = randomUUID();
                const input = { ...args, operationId: randomUUID() };
                const pending = call(tool, input, admitted.access_token, requestId);
                try {
                    await Promise.race([
                        reached.promise,
                        pending.then(() => {
                            throw new Error(`${tool} did not reach the preparation gate`);
                        }),
                    ]);
                    if (loss === "membership removal") {
                        await acl.update({ accessibleUserIds: [ownerUid] });
                    } else {
                        await manage("delete", grantId(admitted)).expect(204);
                    }
                } finally {
                    gate.restore();
                    release.resolve();
                }
                expect((await pending).payload).to.deep.equal({
                    code: "forbidden",
                    error: "Project is inaccessible",
                    requestId,
                });
                if (loss === "membership removal") await acl.set(membership);
                await assertUnchanged();
                expect((await call(tool, input)).payload).to.include({ applied: true, replayed: false });
                await assertChanged();
            } finally {
                await stopTestServer(server);
                await acl.delete();
                await rm(dir, { recursive: true, force: true });
            }
        });
    }

    const scheduleFailures = ["disconnect", "observer"].flatMap(failure =>
        ["retained", "membership removed", "grant revoked"].map(access => ({ failure, access }))
    );
    for (const { failure, access } of scheduleFailures) {
        it(`preserves update_schedule_rule after ${failure} fails (${access})`, async () => {
            const { readFile, rm } = await import("node:fs/promises");
            const Y = await import("yjs");
            const { loadConfig } = await import("../../src/config.js");
            const { createDocumentLoader } = await import("../../src/persistence.js");
            const { startServer } = await import("../../src/server.js");
            const { mcpLogPath } = await import("../../src/utils/log-manager.js");
            const { rpcClient } = await import("../mcp-create-table-fixture.js");
            const { acquireMcpLogDestination } = await import("../mcp-log-destination-fixture.js");
            const { seedProject, startFixture, stopTestServer, tempDir, withRoom } = await import(
                "../server-create-table-fixture.js"
            );
            const grant = async () => {
                const code = await callback(isolated, { agentId }, 200, idToken, "outliner.read outliner.write");
                return (await exchange(isolated, code).expect(200)).body;
            };
            const admitted = await grant(), replacement = await grant();
            const projectId = "agent-" + randomUUID(), ruleId = "daily";
            const room = "projects/" + projectId;
            const acl = getFirestore().collection("projectUsers").doc(projectId);
            const dir = tempDir();
            const server = await startFixture(() =>
                startServer(loadConfig({ PORT: "0", LOG_LEVEL: "silent", DATABASE_PATH: dir }), undefined, {
                    isolatedAgentMcp: true,
                })
            );
            const audit = await acquireMcpLogDestination();
            try {
                await acl.set({ accessibleUserIds: [agentId], title: "Project " + projectId });
                await seedProject(server.hocuspocus, projectId);
                await withRoom(server.hocuspocus, room, doc => {
                    doc.getMap("schedules").set(ruleId, new Y.Map(Object.entries({
                        name: "Daily",
                        targetTableId: "table-existing",
                        sql: "INSERT INTO existing_table (id) VALUES ('original') RETURNING *",
                        rrule: "FREQ=DAILY",
                        dtstart: "2099-01-01T09:00:00",
                        timezone: "UTC",
                        enabled: false,
                    })));
                });
                const mcp = rpcClient(server.server);
                const bearer = admitted.access_token, requestId = randomUUID(), operationId = randomUUID();
                const before = (await mcp.call("get_schedule", { projectId, ruleId }, { bearer })).payload;
                const input = {
                    projectId,
                    ruleId,
                    expectedRevision: before.revision,
                    changes: { name: "After" },
                    operationId,
                };
                const tool = "update_schedule_rule";
                const load = createDocumentLoader(server.persistence!);
                const initial = Y.encodeStateAsUpdate((await load(room))!);
                const rejected = await mcp.call(tool, { ...input, expectedRevision: "stale" }, { bearer });
                expect(rejected.payload.code).to.equal("stale_revision");
                expect(Y.encodeStateAsUpdate((await load(room))!)).to.deep.equal(initial);

                let disconnects = 0, observerFailures = 0;
                server.hocuspocus.configuration.extensions.push({
                    async afterLoadDocument({ documentName, document }) {
                        if (documentName !== room || failure !== "observer") return;
                        const rule = document.getMap<import("yjs").Map<unknown>>("schedules").get(ruleId)!;
                        rule.observe(event => {
                            if (!event.keysChanged.has("name")) return;
                            observerFailures++;
                            throw new Error("private observer failure");
                        });
                    },
                    // The final connection runs this hook after SQLite has stored the update.
                    async onDisconnect({ documentName }) {
                        if (documentName !== room) return;
                        disconnects++;
                        if (access === "membership removed") await acl.update({ accessibleUserIds: [] });
                        if (access === "grant revoked") await manage("delete", grantId(admitted)).expect(204);
                        if (failure === "disconnect") throw new Error("private cleanup failure");
                    },
                });
                const first = await mcp.call(tool, input, { bearer, requestId });
                const committed = (await load(room))!;
                expect(committed.getMap("schedules").toJSON()[ruleId].name).to.equal("After");
                if (access === "retained") {
                    expect(first.payload).to.include({ applied: true, replayed: false });
                } else {
                    expect(first.result.isError).to.equal(true);
                    expect(first.result).not.to.have.property("structuredContent");
                    expect(first.payload).to.deep.equal({
                        code: "forbidden",
                        error: "Project is inaccessible",
                        requestId,
                    });
                }
                if (access === "membership removed") await acl.update({ accessibleUserIds: [agentId] });
                const replay = await mcp.call(tool, input, { bearer: replacement.access_token });
                expect(replay.payload).to.include({ applied: false, replayed: true, priorRevision: before.revision });
                expect(replay.payload.diff.name).to.deep.equal({ before: "Daily", after: "After" });
                expect(disconnects).to.equal(1);
                expect(observerFailures).to.equal(failure === "observer" ? 1 : 0);
                expect(Y.encodeStateAsUpdate((await load(room))!)).to.deep.equal(Y.encodeStateAsUpdate(committed));
                await audit.wait();
                const rows = (await readFile(mcpLogPath, "utf8")).trim().split("\n").map(line => JSON.parse(line))
                    .filter(row => row.event === "mcp_audit" && row.operationId === operationId);
                expect(rows).to.have.length(3);
                expect(rows[0]).to.include({ outcome: "stale_revision", applied: false, replayed: false });
                expect(rows[1]).to.include({
                    requestId,
                    tool,
                    outcome: access === "retained" ? "success" : "forbidden",
                    uidFingerprint: createHash("sha256").update(agentId).digest("hex").slice(0, 12),
                    applied: true,
                    replayed: false,
                    newRevision: replay.payload.revision,
                });
                expect(rows[2]).to.include({ outcome: "success", applied: false, replayed: true });
            } finally {
                audit.release();
                await stopTestServer(server);
                await acl.delete();
                await rm(dir, { recursive: true, force: true });
            }
        });
    }

    it("guards agent MCP membership, stored authors, effects, error context and replay disclosure", async () => {
        const { checkContainerAccess } = await import("../../src/access-control.js");
        const { loadConfig } = await import("../../src/config.js");
        const { startServer } = await import("../../src/server.js");
        const { Project } = await import("../../src/schema/app-schema.js");
        const { seedProject, startFixture, stopTestServer, tempDir, withRoom } = await import(
            "../server-create-table-fixture.js"
        );
        const { rpcClient, deferred } = await import("../mcp-create-table-fixture.js");
        const { acquireMcpLogDestination } = await import("../mcp-log-destination-fixture.js");
        const { mcpLogPath } = await import("../../src/utils/log-manager.js");
        const { IdempotencyCache } = await import("../../src/mcp/mutation-contract.js");
        const { readFile, rm } = await import("node:fs/promises");
        const audit = await acquireMcpLogDestination();
        const dir = tempDir();
        const server = await startFixture(() =>
            startServer(loadConfig({ PORT: "0", LOG_LEVEL: "silent", DATABASE_PATH: dir }), undefined, {
                checkContainerAccess,
                isolatedAgentMcp: true,
            })
        );
        const projectId = "agent-" + randomUUID();
        const ownerProject = "owner-" + randomUUID();
        const createGrant = async (uid = agentId, ownerToken = idToken) => {
            const code = await callback(isolated, { agentId: uid }, 200, ownerToken, "outliner.read outliner.write");
            return (await exchange(isolated, code).expect(200)).body;
        };
        const acl = (id: string) => getFirestore().collection("projectUsers").doc(id);
        try {
            for (const [id, uid] of [[projectId, agentId], [ownerProject, ownerUid]]) {
                await acl(id).set({ accessibleUserIds: [uid], title: "Project " + id });
                await seedProject(server.hocuspocus, id);
            }
            const admitted = await createGrant();
            const replacement = await createGrant();
            const another = await createGrant(foreign, foreignToken);
            const mcp = rpcClient(server.server);
            const call = async (name: string, args: object, bearer = admitted.access_token, requestId?: string) =>
                (await mcp.call(name, args, { bearer, requestId })).payload;
            expect(await call("list_pages", { projectId: ownerProject })).to.include({ code: "forbidden" });
            expect(await call("list_pages", { projectId }, another.access_token)).to.include({ code: "forbidden" });
            expect(await call("resolve_url", { url: "https://outliner.online/Project%20" + projectId }))
                .to.include({ projectId, kind: "project" });
            const args = { projectId, title: "Agent page", operationId: randomUUID() };
            expect(await call("create_page", args, (await issue()).access_token)).to.include({ code: "forbidden" });
            const room = "projects/" + projectId;
            const opened = deferred();
            const release = deferred();
            let context: unknown;
            const openDirect = server.hocuspocus.openDirectConnection.bind(server.hocuspocus);
            const roomHook = sinon.stub(server.hocuspocus, "openDirectConnection").callsFake(async (name, ...rest) => {
                const connection = await openDirect(name, ...rest);
                if (name === room) {
                    context = rest[0];
                    opened.resolve();
                    await release.promise;
                }
                return connection;
            });
            const pending = call("create_page", args);
            try {
                await opened.promise;
                expect(context).to.deep.include({ context: { uid: agentId } });
                await manage("delete", grantId(admitted)).expect(204);
            } finally {
                roomHook.restore();
                release.resolve();
            }
            expect(await pending).to.include({ code: "forbidden" }).not.to.have.property("pageId");
            const getPages = () => call("list_pages", { projectId }, replacement.access_token);
            expect((await getPages()).items.map((item: { text: string; }) => item.text)).to.deep.equal(["Plans"]);
            const created = await call("create_page", args, replacement.access_token);
            expect(created).to.include({ applied: true, replayed: false });
            expect(await call("create_page", args, replacement.access_token))
                .to.include({ pageId: created.pageId, replayed: true });
            expect(
                await withRoom(server.hocuspocus, room, doc => Project.fromDoc(doc).findPage(created.pageId)?.author),
            )
                .to.equal(agentId);
            expect(await call("list_notification_targets", { projectId, limit: 10 }, replacement.access_token))
                .to.include({ projectId });
            expect(
                await call("list_notification_targets", { projectId: ownerProject, limit: 10 },
                    replacement.access_token),
            )
                .to.include({ code: "forbidden" });
            const parentKey = await withRoom(server.hocuspocus, room,
                doc => Project.fromDoc(doc).findPage(created.pageId)!.key);
            const inserted = await call("write_relation", {
                projectId,
                relation: "outline_items",
                operationId: randomUUID(),
                write: { op: "INSERT", destination: { parentKey }, values: { text: "Agent SQL row" } },
            }, replacement.access_token);
            expect(inserted).to.include({ applied: true, replayed: false });
            const child = await withRoom(server.hocuspocus, room,
                doc => Project.fromDoc(doc).findPage(created.pageId)!.items.at(0)!);
            expect(child).to.include({ author: agentId, key: inserted.rowId, text: "Agent SQL row" });
            const pauseCleanup = async (
                operation: () => Promise<Record<string, unknown>>,
                removeAccess: () => Promise<unknown>,
            ) => {
                const reached = deferred();
                const resume = deferred();
                const unload = server.hocuspocus.unloadDocument.bind(server.hocuspocus);
                const hook = sinon.stub(server.hocuspocus, "unloadDocument").callsFake(async document => {
                    if (document.name === room) {
                        reached.resolve();
                        await resume.promise;
                    }
                    return unload(document);
                });
                try {
                    const response = operation();
                    await Promise.race([reached.promise, response.then(() => {
                        throw Error("Cleanup gate missed");
                    })]);
                    await removeAccess();
                    resume.resolve();
                    return await response;
                } finally {
                    resume.resolve();
                    hook.restore();
                }
            };
            const commitGrant = await createGrant();
            const commitId = "commit-" + randomUUID();
            const commitArgs = { projectId, title: "Committed before revocation", operationId: randomUUID() };
            const withheld = await pauseCleanup(
                () => call("create_page", commitArgs, commitGrant.access_token, commitId),
                () => manage("delete", grantId(commitGrant)).expect(204),
            );
            expect(withheld).to.deep.equal({
                code: "forbidden",
                error: "Project is inaccessible",
                requestId: commitId,
            });
            const errorId = "error-" + randomUUID();
            const error = await pauseCleanup(
                () =>
                    call("create_page", { ...commitArgs, operationId: randomUUID() }, replacement.access_token,
                        errorId),
                () => acl(projectId).update({ accessibleUserIds: [ownerUid] }),
            );
            expect(error).to.deep.equal({ code: "forbidden", error: "Project is inaccessible", requestId: errorId });
            await acl(projectId).update({ accessibleUserIds: [agentId] });

            const replayId = "replay-" + randomUUID();
            const replayGrant = await createGrant();
            const reachedReplay = deferred();
            const resumeReplay = deferred();
            const runChecked = IdempotencyCache.prototype.runChecked;
            const cacheHook = sinon.stub(IdempotencyCache.prototype, "runChecked").callsFake(async function(
                this: IdempotencyCache,
                ...args: Parameters<typeof runChecked>
            ) {
                const receipt = await runChecked.apply(this, args);
                if (receipt.replayed) {
                    reachedReplay.resolve();
                    await resumeReplay.promise;
                }
                return receipt;
            });
            try {
                const replay = call("create_page", commitArgs, replayGrant.access_token, replayId);
                await Promise.race([reachedReplay.promise, replay.then(() => {
                    throw Error("Replay gate missed");
                })]);
                await manage("delete", grantId(replayGrant)).expect(204);
                resumeReplay.resolve();
                expect(await replay).to.deep.equal({
                    code: "forbidden",
                    error: "Project is inaccessible",
                    requestId: replayId,
                });
            } finally {
                resumeReplay.resolve();
                cacheHook.restore();
            }
            expect(await call("create_page", commitArgs, replacement.access_token))
                .to.include({ applied: true, replayed: true, title: commitArgs.title });
            expect((await getPages()).items.map((item: { text: string; }) => item.text))
                .to.deep.equal(["Plans", "Agent page", commitArgs.title]);
            await audit.wait();
            const records = (await readFile(mcpLogPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
            const fingerprint = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
            expect(records.find(record => record.event === "mcp_audit" && record.requestId === commitId))
                .to.include({ outcome: "forbidden", uidFingerprint: fingerprint, applied: true, replayed: false });
            expect(records.find(record => record.event === "mcp_audit" && record.requestId === replayId))
                .to.include({ outcome: "forbidden", uidFingerprint: fingerprint, applied: true, replayed: true });
        } finally {
            await stopTestServer(server);
            audit.release();
            await rm(dir, { recursive: true, force: true });
            await Promise.all([acl(projectId).delete(), acl(ownerProject).delete()]);
        }
    });

    it("lists redacted owner grants and revokes only the selected grant even while suspended", async () => {
        const a = await issue();
        const b = await issue();
        const id = grantId(a);
        const other = grantId(b);
        const expected = { grantId: id, clientLabel: "Example client", status: "active" };
        expect((await manage("get", id).expect(200)).body).to.deep.equal(expected);
        expect((await manage("get").expect(200)).body).to.deep.include(expected);
        expect((await manage("get", "", foreignToken).expect(200)).body.map((g: { grantId: string; }) => g.grantId))
            .not.to.include(id);
        await manage("get", id, foreignToken).expect(404);
        await manage("delete", id, foreignToken).expect(404);
        await manage("get", "", a.access_token).expect(401);
        await manage("delete", id, a.access_token).expect(401);
        await getAuth().updateUser(ownerUid, { disabled: true });
        try {
            await manage("get").expect(401);
            await manage("get", id).expect(401);
            await manage("delete", id).expect(401);
            await assertDenied(a.access_token);
        } finally {
            await getAuth().updateUser(ownerUid, { disabled: false });
        }
        expect((await manage("get", id).expect(200)).body).to.deep.equal(expected);
        // Revoke the exact grant at the live token boundary before suspension.
        const { verifyAgentAccessToken } = await import("../../src/oauth/tokens.js");
        expect((await verifyAgentAccessToken(b.access_token)).agentGrant.grantId).to.equal(other);
        await manage("delete", id).expect(204);
        await assertDenied(a.access_token);
        const records = () =>
            getFirestore().collection("oauthRefreshTokens").where("agentGrant.grantId", "==", id).get();
        const original = (await records()).docs.map(doc => doc.data());
        await refresh(isolated, a.refresh_token).expect(400);
        expect((await records()).docs.map(doc => doc.data())).to.deep.equal(original);
        await refresh(isolated, b.refresh_token).expect(200);
        await transition("suspended");
        expect((await manage("get", other).expect(200)).body.status).to.equal("invalidated");
        await manage("delete", other).expect(204);
        expect((await manage("get", other).expect(200)).body.status).to.equal("revoked");
        await transition("active");
        await assertDenied(b.access_token);
    });

    it("invalidates approvals and issued access and refresh tokens on lifecycle transitions", async () => {
        const staleCode = await callback(isolated, { agentId });
        const old = await issue();
        await transition("suspended");
        await assertDenied(old.access_token);
        await refresh(isolated, old.refresh_token).expect(400);
        await transition("active");
        await exchange(isolated, staleCode).expect(400);
        await assertDenied(old.access_token);
        await refresh(isolated, old.refresh_token).expect(400);
        const fresh = await issue();
        await refresh(isolated, fresh.refresh_token).expect(200);

        const victim = await enroll();
        const issued = await issue(victim.token, victim.id);
        const code = await callback(isolated, { agentId: victim.id }, 200, victim.token);
        await request(legacy).delete("/api/agents/" + victim.id).auth(victim.token, { type: "bearer" }).expect(200);
        await assertDenied(issued.access_token);
        await refresh(isolated, issued.refresh_token).expect(400);
        await exchange(isolated, code).expect(400);
    });

    it("prevents missing and replacement owner authority from managing or using predecessor grants", async () => {
        const victim = await enroll();
        const issued = await issue(victim.token, victim.id);
        const code = await callback(isolated, { agentId: victim.id }, 200, victim.token);
        const id = grantId(issued);
        await getAuth().deleteUser(victim.uid);
        await manage("get", "", victim.token).expect(401);
        await manage("delete", id, victim.token).expect(401);
        await assertDenied(issued.access_token);
        await refresh(isolated, issued.refresh_token).expect(400);
        await exchange(isolated, code).expect(400);

        const email = randomUUID() + "@example.org";
        const password = randomUUID();
        await getAuth().createUser({ uid: victim.uid, email, password });
        const login = async () => {
            const response = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST
                + "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email, password, returnSecureToken: true }),
            });
            expect(response.status).to.equal(200);
            return (await response.json()).idToken;
        };
        await request(legacy).post("/api/agents/enroll").auth(await login(), { type: "bearer" }).expect(204);
        const replacement = await login();
        expect((await manage("get", "", replacement).expect(200)).body).to.deep.equal([]);
        await manage("get", id, replacement).expect(404);
        await manage("delete", id, replacement).expect(404);
        await assertDenied(issued.access_token);
        await refresh(isolated, issued.refresh_token).expect(400);
        expect((await getFirestore().collection("oauthAgentGrants").doc(id).get()).data()?.revoked).to.equal(false);
    });

    it("rejects tokens when the exact durable grant is missing or mismatched", async () => {
        const a = await issue();
        const b = await issue();
        const ref = getFirestore().collection("oauthAgentGrants").doc(grantId(a));
        await ref.update({ scope: "outliner.write" });
        await assertDenied(a.access_token);
        await refresh(isolated, a.refresh_token).expect(400);
        await ref.delete();
        await assertDenied(a.access_token);
        await refresh(isolated, a.refresh_token).expect(400);
        await refresh(isolated, b.refresh_token).expect(200);
    });

    it("does not disclose or revoke grants without their retained agent ownership evidence", async () => {
        const victim = await enroll();
        const issued = await issue(victim.token, victim.id);
        const id = grantId(issued);
        await getFirestore().collection("agentAccounts").doc(victim.id).delete();
        expect((await manage("get", "", victim.token).expect(200)).body).to.deep.equal([]);
        await manage("get", id, victim.token).expect(404);
        await manage("delete", id, victim.token).expect(404);
        expect((await getFirestore().collection("oauthAgentGrants").doc(id).get()).data()?.revoked).to.equal(false);
        await assertDenied(issued.access_token);
        await refresh(isolated, issued.refresh_token).expect(400);
    });

    it("fails closed when owner authority is unavailable without revoking the grant", async () => {
        const issued = await issue();
        const id = grantId(issued);
        const worker = fork(new URL("../agent-worker.ts", import.meta.url), {
            env: { ...process.env, FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:1" },
        });
        try {
            const [port] = await once(worker, "message");
            const unavailable = request("http://127.0.0.1:" + port);
            await unavailable.get(path).auth(idToken, { type: "bearer" }).expect(401);
            await unavailable.get(path + "/" + id).auth(idToken, { type: "bearer" }).expect(401);
            await unavailable.delete(path + "/" + id).auth(idToken, { type: "bearer" }).expect(401);
            await unavailable.post("/oauth/token").type("form")
                .send({ grant_type: "refresh_token", refresh_token: issued.refresh_token, client_id }).expect(400);
        } finally {
            const exited = once(worker, "exit");
            worker.kill();
            await exited;
        }
        expect((await manage("get", id).expect(200)).body.status).to.equal("active");
        await refresh(isolated, issued.refresh_token).expect(200);
    });

    for (const first of ["revocation", "rotation"] as const) {
        it("serializes refresh and revocation when " + first + " commits first", async () => {
            const { createOAuthRouter } = await import("../../src/oauth/oauth-api.js");
            const { createFirestoreRefreshTokenStore, hashToken } = await import("../../src/oauth/store.js");
            const issued = await issue();
            const id = grantId(issued);
            const grant = getFirestore().collection("oauthAgentGrants").doc(id);
            const records = () =>
                getFirestore().collection("oauthRefreshTokens").where("agentGrant.grantId", "==", id).get();
            const original = (await records()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
            expect(original).to.have.lengthOf(1);
            expect(original[0]).to.include({ tokenHash: hashToken(issued.refresh_token), revoked: false });

            let reached!: () => void;
            let release!: () => void;
            const atBoundary = new Promise<void>(resolve => reached = resolve);
            const released = new Promise<void>(resolve => release = resolve);
            const pause = async () => {
                reached();
                await released;
            };
            let checkedGrantInTransaction = false;
            class RotationFirestore extends Firestore {
                override async runTransaction<T>(
                    update: (transaction: Transaction) => Promise<T>,
                    options?: Parameters<Firestore["runTransaction"]>[1],
                ): Promise<T> {
                    // Firestore locks documents read by a write transaction. Let revocation finish
                    // before those reads, or wait until rotation commits and releases its locks.
                    if (first === "revocation") await pause();
                    const result = await super.runTransaction(async tx => {
                        const reads = sinon.spy(tx, "get");
                        try {
                            return await update(tx);
                        } finally {
                            checkedGrantInTransaction = reads.calledWith(grant);
                            reads.restore();
                        }
                    }, options);
                    if (first === "rotation") await pause();
                    return result;
                }
            }
            const db = new RotationFirestore({ projectId: getFirestore().projectId });
            const app = express().use(createOAuthRouter({
                isolatedAgentValidation: true,
                refreshTokenStore: createFirestoreRefreshTokenStore(db),
            }));
            const pending = refresh(app, issued.refresh_token).then(response => response);
            try {
                try {
                    await Promise.race([
                        atBoundary,
                        pending.then(() => {
                            throw new Error("Refresh finished before the transaction boundary");
                        }),
                    ]);
                    await manage("delete", id).expect(204);
                } finally {
                    release();
                }
                const response = await pending;
                expect(response.status).to.equal(400);
                expect(response.body.error).to.equal("invalid_grant");
                const persisted = (await records()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
                if (first === "revocation") {
                    expect(persisted).to.deep.equal(original);
                } else {
                    expect(persisted).to.have.lengthOf(2);
                    expect(persisted.find(record => record.id === original[0].id)).to.deep.equal({
                        ...original[0],
                        revoked: true,
                    });
                    expect(persisted.find(record => record.id !== original[0].id)).to.include({ revoked: false });
                }
                expect(checkedGrantInTransaction).to.equal(true);
            } finally {
                await pending.catch(() => undefined);
                await db.terminate();
            }
        });
    }

    it("preserves grant revocation across a service restart", async () => {
        const a = await issue();
        const b = await issue();
        const id = grantId(a);
        const rotated = await refresh(isolated, a.refresh_token).expect(200);
        await manage("delete", id).expect(204);
        await refresh(isolated, a.refresh_token).expect(400);
        await refresh(isolated, rotated.body.refresh_token).expect(400);
        let worker: ChildProcess | undefined;
        try {
            worker = fork(new URL("../agent-worker.ts", import.meta.url));
            const [port] = await once(worker, "message");
            const url = "http://127.0.0.1:" + port;
            const restarted = request(url);
            const redacted = await restarted.get(path + "/" + id).auth(idToken, { type: "bearer" }).expect(200);
            expect(redacted.body.status).to.equal("revoked");
            const rotate = (refresh_token: string) =>
                restarted.post("/oauth/token").type("form")
                    .send({ grant_type: "refresh_token", refresh_token, client_id });
            await rotate(a.refresh_token).expect(400);
            await rotate(rotated.body.refresh_token).expect(400);
            await rotate(b.refresh_token).expect(200);
        } finally {
            if (worker) {
                const exited = once(worker, "exit");
                worker.kill();
                await exited;
            }
        }
    });

    for (const phase of ["before persistence", "after persistence"] as const) {
        it("withholds OAuth token disclosure when the grant is revoked " + phase, async () => {
            const { createOAuthRouter } = await import("../../src/oauth/oauth-api.js");
            const { createFirestoreRefreshTokenStore } = await import("../../src/oauth/store.js");
            const store = createFirestoreRefreshTokenStore();
            let release!: () => void;
            let started!: (id: string) => void;
            const paused = new Promise<void>(resolve => release = resolve);
            const reached = new Promise<string>(resolve => started = resolve);
            const delayed = express().use(express.json()).use(createOAuthRouter({
                isolatedAgentValidation: true,
                refreshTokenStore: {
                    ...store,
                    async issue(grant) {
                        if (phase === "before persistence") {
                            started(grant.agentGrant!.grantId);
                            await paused;
                        }
                        const token = await store.issue(grant);
                        if (phase === "after persistence") {
                            started(grant.agentGrant!.grantId);
                            await paused;
                        }
                        return token;
                    },
                },
            }));
            const code = await callback(delayed, { agentId });
            const pending = exchange(delayed, code).then(response => response);
            const id = await reached;
            await manage("delete", id).expect(204);
            release();
            const response = await pending;
            expect(response.status).to.equal(400);
            expect(response.body).to.deep.equal({ error: "invalid_grant" });
            const records = await getFirestore().collection("oauthRefreshTokens").where("agentGrant.grantId", "==", id)
                .get();
            expect(records.size).to.equal(phase === "before persistence" ? 0 : 1);
        });
    }

    for (const phase of ["effect", "result", "error"] as const) {
        it("denies revoked authority at the delayed " + phase + " boundary without falsifying committed effects",
            async () => {
                const { runAgentOperation, AgentAuthorizationError } = await import("../../src/oauth/tokens.js");
                const a = await issue();
                const b = await issue();
                let release!: () => void;
                let started!: () => void;
                const paused = new Promise<void>(resolve => release = resolve);
                const reached = new Promise<void>(resolve => started = resolve);
                const audit: string[] = [];
                const effects: string[] = [];
                const protectedApp = express().get("/protected", async (req, res) => {
                    try {
                        await runAgentOperation(req.headers.authorization!.slice(7), async authorization => {
                            if (phase === "effect") {
                                started();
                                await paused;
                            }
                            await authorization.effect(() => {
                                effects.push(authorization.agentGrant.grantId);
                                audit.push("committed");
                            });
                            if (phase !== "effect") {
                                started();
                                await paused;
                            }
                            if (phase === "error") throw new Error("secret operation context");
                            return "protected result";
                        }, result => res.json({ result }), error => res.status(409).json({ error: String(error) }));
                    } catch (err) {
                        if (err instanceof AgentAuthorizationError) res.sendStatus(401);
                        else throw err;
                    }
                });
                const pending = request(protectedApp).get("/protected").auth(a.access_token, { type: "bearer" }).then(
                    r => r,
                );
                await reached;
                await manage("delete", grantId(a)).expect(204);
                release();
                const response = await pending;
                expect(response.status).to.equal(401);
                expect(response.text).not.to.include("secret operation context").and.not.to.include("protected result");
                expect(effects).to.deep.equal(phase === "effect" ? [] : [grantId(a)]);
                expect(audit).to.deep.equal(phase === "effect" ? [] : ["committed"]);
                await request(protectedApp).get("/protected").auth(a.access_token, { type: "bearer" }).expect(401);
                const survivor = await request(protectedApp).get("/protected").auth(b.access_token, { type: "bearer" });
                expect(survivor.status).to.equal(phase === "error" ? 409 : 200);
                expect(effects.at(-1)).to.equal(grantId(b));
            });
    }

    it("shares owner notification settings through isolated MCP and rechecks grant and target access", async () => {
        const { default: Database } = await import("better-sqlite3");
        const { readFile } = await import("node:fs/promises");
        const { mcpLogPath } = await import("../../src/utils/log-manager.js");
        const { acquireMcpLogDestination } = await import("../mcp-log-destination-fixture.js");
        const { rpc } = await import("../mcp-events-fixture.js");
        const { deferred } = await import("../mcp-create-table-fixture.js");
        const { createMcpRouter } = await import("../../src/mcp/mcp-api.js");
        const { AgentProjectAuthority } = await import("../../src/mcp/agent-project-authority.js");
        const { NotificationSettingsService } = await import("../../src/notifications/settings-service.js");
        const { NotificationSettingsStore } = await import("../../src/notifications/settings-store.js");
        const { checkContainerAccess } = await import("../../src/access-control.js");
        const { agentProjectAuthority } = await import("../../src/mcp/agent-project-authority.js");
        const writeGrant = async (id = agentId) =>
            (await exchange(isolated,
                await callback(isolated, { agentId: id }, 200, idToken, "outliner.read outliner.write")).expect(200))
                .body;
        const secondAgent = (await request(legacy).post("/api/agents").auth(idToken, { type: "bearer" })
            .send({ name: "Settings assistant" }).expect(201)).body.id;
        const writer = await writeGrant();
        const survivor = await writeGrant(secondAgent);
        const readOnly = await issue();
        const projectId = "settings-" + randomUUID();
        const acl = getFirestore().collection("projectUsers").doc(projectId);
        const membership = (ids: string[]) => acl.set({ accessibleUserIds: ids, title: "Settings fixture" });
        const target = { projectId, kind: "grid" as const, objectId: "private-grid" };
        const rule = {
            ruleId: "opaque-rule",
            target,
            enabled: false,
            channels: { mcp: true, mobile: false },
            context: { version: 1, locale: "en-US", timeZone: "UTC", surface: "table" },
        };
        const db = new Database(":memory:");
        let afterTarget: (() => Promise<void>) | undefined;
        const service = new NotificationSettingsService(new NotificationSettingsStore(() => db), {
            assertTarget: async (_uid, selection) => {
                await agentProjectAuthority.getStore()!.authorize(selection.projectId);
                expect(selection).to.deep.equal(target);
                await afterTarget?.();
            },
            listTargets: async () => [{
                objectId: target.objectId,
                kind: target.kind,
                name: "Private title",
                contextShape: "grid",
            }],
        });
        const app = express().use(express.json()).use(
            createMcpRouter({} as never, undefined, "http://localhost", undefined, undefined, undefined, undefined,
                undefined, undefined, undefined, undefined, service, undefined, undefined,
                (uid, id, tx) => checkContainerAccess(uid, id, undefined, tx)),
        );
        const callTool = async (name: string, args: object, bearer = survivor.access_token) => {
            const response = await rpc(app, "tools/call", { name, arguments: args }, bearer, 200);
            if (!response.result || response.error) {
                throw new Error(`MCP ${name} did not return a tool result`);
            }
            return response.result;
        };
        const call = async (name: string, args: object, bearer?: string) => {
            const result = await callTool(name, args, bearer);
            if (result.structuredContent !== undefined) return result.structuredContent;
            const content = result.content?.[0];
            if (result.isError && content?.type === "text") {
                try {
                    return JSON.parse(content.text);
                } catch {
                    throw new Error(`MCP ${name} returned a tool error without a JSON payload`);
                }
            }
            throw new Error(`MCP ${name} did not return structured content`);
        };
        const get = () => call("get_notification_settings", {});
        const update = (expectedRevision: number, upsert: object[], bearer?: string, removeRuleIds: string[] = []) =>
            call("update_notification_settings", { expectedRevision, upsert, removeRuleIds }, bearer);
        const redacted = { ruleId: rule.ruleId, enabled: false, channels: rule.channels };
        const pause = () => {
            const reached = deferred();
            const release = deferred();
            return {
                reached,
                release,
                async wait() {
                    reached.resolve();
                    await release.promise;
                },
            };
        };
        const audit = await acquireMcpLogDestination();
        try {
            const victim = await enroll();
            const victimGrant = await issue(victim.token, victim.id);
            const assertSettingsUnauthenticated = () =>
                request(app).post("/mcp").auth(victimGrant.access_token, { type: "bearer" }).send({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "get_notification_settings", arguments: {} },
                }).expect(401, { error: "invalid_token" });
            await getAuth().deleteUser(victim.uid);
            await assertSettingsUnauthenticated();
            await getAuth().createUser({ uid: victim.uid });
            try {
                await getAuth().setCustomUserClaims(victim.uid, { agentOwnerIncarnation: randomUUID() });
                await assertSettingsUnauthenticated();
            } finally {
                await getAuth().deleteUser(victim.uid);
            }

            await membership([agentId, secondAgent]);
            expect(await update(0, [rule], readOnly.access_token)).to.include({ code: "forbidden" });

            for (const remove of ["membership", "grant", "owner"]) {
                const gate = pause();
                afterTarget = gate.wait;
                const admitted = remove === "grant" ? await writeGrant() : writer;
                const pending = update(0, [rule], admitted.access_token);
                await gate.reached.promise;
                try {
                    if (remove === "grant") await manage("delete", grantId(admitted)).expect(204);
                    else if (remove === "owner") await getAuth().updateUser(ownerUid, { disabled: true });
                    else await membership([secondAgent, ownerUid]);
                } finally {
                    gate.release.resolve();
                }
                try {
                    expect(await pending).to.include({ code: "forbidden" });
                } finally {
                    if (remove === "owner") await getAuth().updateUser(ownerUid, { disabled: false });
                }
                expect(await get()).to.deep.equal({ revision: 0, rules: [] });
                await membership([agentId, secondAgent]);
            }
            afterTarget = undefined;
            expect((await update(0, [rule], writer.access_token)).settings).to.deep.equal({
                revision: 1,
                rules: [rule],
            });
            expect(service.get(agentId)).to.deep.equal({ revision: 0, rules: [] });

            const authorize = AgentProjectAuthority.prototype.accessibleProjects;
            const authorizeGrant = AgentProjectAuthority.prototype.authorize;
            const loseMembership = async (start: () => Promise<any>, method: "accessibleProjects" | "authorize") => {
                await membership([agentId, secondAgent]);
                const gate = pause();
                const boundary = method === "accessibleProjects"
                    ? sinon.stub(AgentProjectAuthority.prototype, method)
                        .callsFake(async function(this: InstanceType<typeof AgentProjectAuthority>, ids) {
                            if (ids.includes(projectId)) await gate.wait();
                            return authorize.call(this, ids);
                        })
                    : sinon.stub(AgentProjectAuthority.prototype, method)
                        .callsFake(async function(this: InstanceType<typeof AgentProjectAuthority>, id?: string) {
                            await gate.wait();
                            return authorizeGrant.call(this, id);
                        });
                const pending = start();
                try {
                    await gate.reached.promise;
                    await membership([ownerUid]);
                } finally {
                    boundary.restore();
                    gate.release.resolve();
                }
                return pending;
            };
            expect(await call("get_notification_settings", {}, readOnly.access_token))
                .to.deep.equal({ revision: 1, rules: [rule] });
            expect(await call("list_notification_targets", { projectId, limit: 10 }))
                .to.have.property("targets").with.length(1);
            expect(await loseMembership(get, "accessibleProjects")).to.deep.equal({ revision: 1, rules: [redacted] });
            expect(await loseMembership(() => update(1, [{ ruleId: rule.ruleId }]), "accessibleProjects"))
                .to.deep.equal({ applied: false, priorRevision: 1, settings: { revision: 1, rules: [redacted] } });
            expect(await call("list_notification_targets", { projectId, limit: 10 }))
                .to.include({ code: "forbidden" });
            expect(await update(1, [{ ...rule, ruleId: "new-rule" }])).to.include({ code: "forbidden" });
            expect(await update(1, [{ ...rule, target: { ...target, projectId: "missing-" + randomUUID() } }]))
                .to.include({ code: "forbidden" });
            // Unknown top-level arguments are rejected by the strict tool schema before dispatch.
            const invalidInput = await callTool("update_notification_settings", {
                expectedRevision: 1,
                upsert: [],
                removeRuleIds: [],
                deleteAccount: true,
            });
            expect(invalidInput.isError, "strict tool input rejection").to.equal(true);
            expect(invalidInput.structuredContent, "strict rejection has no protected result").to.equal(undefined);
            expect(
                invalidInput.content?.[0]?.text?.startsWith(
                    "Invalid arguments for tool update_notification_settings: ",
                ),
                "strict update schema diagnostic",
            ).to.equal(true);
            // Upsert entries reach the handler, which returns the structured validation error.
            expect(await call("update_notification_settings", {
                expectedRevision: 1,
                upsert: [{ ruleId: rule.ruleId, grantId: "unlisted" }],
                removeRuleIds: [],
            })).to.include({ code: "invalid_argument" });
            const edited = await update(1, [{ ruleId: rule.ruleId, enabled: true }]);
            expect(edited.settings).to.deep.equal({ revision: 2, rules: [{ ...redacted, enabled: true }] });
            const conflict = await loseMembership(() => update(1, []), "authorize");
            expect(conflict).to.include({ code: "stale_revision" });
            expect(JSON.stringify(conflict)).not.to.include(projectId).and.not.to.include(target.objectId);

            const committed = pause();
            const disclosure = sinon.stub(AgentProjectAuthority.prototype, "accessibleProjects")
                .callsFake(async function(this: InstanceType<typeof AgentProjectAuthority>, ids) {
                    if (ids.length) await committed.wait();
                    return authorize.call(this, ids);
                });
            const pendingWrite = update(2, [{ ruleId: rule.ruleId, enabled: false }], writer.access_token);
            await committed.reached.promise;
            try {
                await manage("delete", grantId(writer)).expect(204);
            } finally {
                disclosure.restore();
                committed.release.resolve();
            }
            expect(await pendingWrite).to.include({ code: "forbidden" }).not.to.have.property("settings");
            expect(await get()).to.deep.equal({ revision: 3, rules: [redacted] });
            await audit.wait();
            const rows = (await readFile(mcpLogPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
            expect(rows.some(row =>
                row.event === "mcp_audit" && row.tool === "update_notification_settings"
                && row.outcome === "forbidden" && row.applied === true
                && row.priorRevision === "2" && row.newRevision === "3"
            )).to.equal(true);
            expect((await update(3, [], undefined, [rule.ruleId])).settings).to.deep.equal({ revision: 4, rules: [] });
        } finally {
            audit.release();
            db.close();
            await acl.delete();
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
