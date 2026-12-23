import "./oauth/agent-grants.emulator.js";
import { expect } from "chai";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import request from "supertest";
import { checkContainerAccess, findAccessibleProjectIds } from "../src/access-control.js";
import { lookupActiveAgent } from "../src/agent-accounts.js";
import { getAuthorizedProjectDescriptorForWrite, listAccessibleProjectDescriptors } from "../src/project-directory.js";

describe("agent accounts with Auth and Firestore emulators", function() {
    this.timeout(120000);
    const path = "/api/agents";
    const password = randomUUID();
    let worker: ChildProcess;
    let url: string;
    async function start() {
        worker = fork(new URL("./agent-worker.ts", import.meta.url));
        const [port] = await once(worker, "message");
        url = "http://127.0.0.1:" + port;
    }
    async function stop() {
        const exited = once(worker, "exit");
        worker.kill();
        await exited;
    }
    async function owner(uid = randomUUID()) {
        const email = randomUUID() + "@example.org";
        await getAuth().createUser({ uid, email, password });
        async function signIn() {
            const host = process.env.FIREBASE_AUTH_EMULATOR_HOST;
            const response = await fetch(
                "http://" + host + "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ email, password, returnSecureToken: true }),
                },
            );
            expect(response.status).to.equal(200);
            return "Bearer " + (await response.json()).idToken;
        }
        const original = await signIn();
        await request(url).post(path + "/enroll").set("Authorization", original).expect(204);
        await request(url).get(path).set("Authorization", original).expect(403);
        return { uid, token: await signIn(), signIn };
    }
    it("preserves attribution and revokes authority across processes, transitions and UID reuse", async () => {
        for (const host of [process.env.FIREBASE_AUTH_EMULATOR_HOST, process.env.FIRESTORE_EMULATOR_HOST]) {
            expect(host).to.match(/^127\.0\.0\.1:\d+$/);
        }
        process.env.GCLOUD_PROJECT ??= "demo-agent-6217";
        const app = initializeApp({ projectId: process.env.GCLOUD_PROJECT });
        try {
            await start();
            const { uid, token, signIn } = await owner();
            const other = await owner();
            const users = async () => (await getAuth().listUsers()).users.map(u => u.uid).sort();
            const before = await users();
            const create = async (name: string) =>
                (await request(url).post(path).set("Authorization", token).send({ name, ownerUid: other.uid }).expect(
                    201,
                )).body;
            const list = async (auth = token) =>
                (await request(url).get(path).set("Authorization", auth).expect(200)).body;
            const a = await create("alpha");
            const b = await create("beta");
            expect(a.id).to.have.length.greaterThan(128);
            expect(a.id).not.to.equal(b.id);
            expect(a).to.deep.equal({ id: a.id, name: "alpha", ownerUid: uid, generation: 0, state: "active" });
            expect(b).to.deep.equal({ ...a, id: b.id, name: "beta" });
            expect(await users()).to.deep.equal(before);
            await stop();
            await start();
            expect(await list()).to.have.deep.members([a, b]);
            expect(await list(other.token)).to.deep.equal([]);
            expect(await lookupActiveAgent(a.id)).to.deep.equal(a);
            expect(await lookupActiveAgent("agent:" + "0".repeat(128))).to.equal(undefined);
            const item = path + "/" + a.id;
            const patch = (body: object, auth = token) =>
                request(url).patch(item).set("Authorization", auth).send(body);
            await request(url).post(path).send({ name: "spoof", ownerUid: uid }).expect(401);
            await patch({ name: "spoof" }, "Bearer " + b.id).expect(401);
            await patch({ state: "suspended" }, other.token).expect(404);
            await request(url).delete(item).set("Authorization", other.token).expect(404);
            await patch({ ownerUid: other.uid, name: "spoof" }).expect(400);
            expect(await list()).to.have.deep.members([a, b]);

            // Keep the same enrolled owner so neither ownership nor incarnation can explain a denial.
            const claims = (await getAuth().getUser(uid)).customClaims ?? {};
            expect(claims.agentOwnerIncarnation).to.be.a("string");
            await getAuth().setCustomUserClaims(uid, { ...claims, agentId: a.id });
            const agentToken = await signIn();
            const decoded = await getAuth().verifyIdToken(agentToken.slice("Bearer ".length), true);
            expect(decoded).to.include({ uid, agentId: a.id, agentOwnerIncarnation: claims.agentOwnerIncarnation });
            await request(url).post(path).set("Authorization", agentToken).send({ name: "spoof" }).expect(403);
            await request(url).get(path).set("Authorization", agentToken).expect(403);
            await patch({ name: "new" }, agentToken).expect(403);
            await request(url).delete(item).set("Authorization", agentToken).expect(403);

            await getAuth().setCustomUserClaims(uid, claims);
            const humanToken = await signIn();
            expect(await list(humanToken)).to.have.deep.members([a, b]);
            await patch({ name: "new" }, humanToken).expect(200);
            const suspend = () => patch({ state: "suspended" }).expect(200);
            const activate = () => patch({ state: "active" }).expect(200);
            const suspended = { ...a, name: "new", generation: 1, state: "suspended" };
            for (const result of await Promise.all([suspend(), suspend()])) {
                expect(result.body).to.deep.equal(suspended);
            }
            expect(await lookupActiveAgent(a.id)).to.equal(undefined);
            await activate();
            expect(await lookupActiveAgent(a.id)).to.deep.equal({ ...suspended, state: "active" });
            const [paused, resumed] = await Promise.all([suspend(), activate()]);
            expect(paused.body.generation).to.equal(2);
            expect(resumed.body.generation).to.be.oneOf([1, 2]);
            await activate();
            await stop();
            await start();
            expect(await lookupActiveAgent(a.id)).to.deep.equal({ ...suspended, state: "active", generation: 2 });
            const deleted = { ...suspended, state: "deleted", generation: 3 };
            await request(url).delete(item).set("Authorization", token).expect(200, deleted);
            await patch({ state: "active" }).expect(404);
            await patch({ name: "overwrite" }).expect(404);
            expect(await lookupActiveAgent(a.id)).to.equal(undefined);
            expect((await create("new")).id).not.to.equal(a.id);
            expect(await list()).to.deep.include(deleted);
            await stop();
            await start();
            expect(await list()).to.deep.include(deleted);
            expect(await lookupActiveAgent(a.id)).to.equal(undefined);
            await patch({ state: "active" }).expect(404);

            await getAuth().updateUser(uid, { disabled: true });
            expect(await lookupActiveAgent(b.id)).to.equal(undefined);
            await request(url).get(path).set("Authorization", token).expect(401);
            await getAuth().updateUser(uid, { disabled: false });
            expect(await lookupActiveAgent(b.id)).to.deep.equal(b);
            await getAuth().deleteUser(uid);
            expect(await lookupActiveAgent(b.id)).to.equal(undefined);
            await request(url).post(path).set("Authorization", token).send({ name: "gone" }).expect(401);
            const replacement = await owner(uid);
            expect(await list(replacement.token)).to.deep.equal([]);
            await request(url).delete(path + "/" + b.id).set("Authorization", replacement.token).expect(404);
            expect(await lookupActiveAgent(b.id)).to.equal(undefined);
            const fresh = await request(url).post(path).set("Authorization", replacement.token)
                .send({ name: "fresh" }).expect(201);
            expect(await lookupActiveAgent(fresh.body.id)).to.deep.equal(fresh.body);
            const stale = await request(url).delete(path + "/" + fresh.body.id).set("Authorization", token);
            expect(stale.status).to.be.oneOf([401, 403]);
            expect(await list(replacement.token)).to.deep.equal([fresh.body]);
            await getAuth().deleteUsers([uid, other.uid]);
        } finally {
            if (worker?.exitCode === null && !worker.killed) await stop();
            await deleteApp(app);
        }
    });
    describe("independent agent project membership", () => {
        const api = request("http://127.0.0.1:57000");
        let app: ReturnType<typeof initializeApp>;
        before(async () => {
            for (const host of [process.env.FIREBASE_AUTH_EMULATOR_HOST, process.env.FIRESTORE_EMULATOR_HOST]) {
                expect(host).to.match(/^127\.0\.0\.1:\d+$/);
            }
            app = initializeApp({ projectId: process.env.GCLOUD_PROJECT });
            await start();
        });
        after(async () => {
            await stop();
            await deleteApp(app);
        });
        const post = (endpoint: string, token: string, body: object) =>
            api.post("/api/" + endpoint).send({ ...body, idToken: token.slice(7) });
        async function project(token: string) {
            const projectId = randomUUID();
            const title = "Agent test " + projectId;
            await post("saveProject", token, { projectId, title }).expect(200);
            const link = await post("generateProjectShareLink", token, { projectId }).expect(200);
            const ref = getFirestore().collection("projectUsers").doc(projectId);
            return {
                projectId,
                title,
                ref,
                data: async () => (await ref.get()).data(),
                accept: (auth: string, agentId?: string) =>
                    post("acceptProjectShareLink", auth, { token: link.body.token, agentId }),
                remove: (auth: string, agentId: string) => post("removeProjectAgent", auth, { projectId, agentId }),
                leave: (auth: string) => post("deleteProject", auth, { projectId }).expect(200),
            };
        }
        async function agent(token: string): Promise<string> {
            return (await request(url).post(path).set("Authorization", token).send({ name: "reader" }).expect(201)).body
                .id;
        }
        const index = async (id: string) =>
            (await getFirestore().collection("userProjects").doc(id).get()).data()?.accessibleProjectIds;

        it("rejects agent credentials for both human and agent share-link acceptance without writing memberships", async () => {
            const member = await owner();
            const human = await owner();
            const p = await project(member.token);
            const id = await agent(human.token);
            const claims = (await getAuth().getUser(human.uid)).customClaims ?? {};
            expect(claims.agentOwnerIncarnation).to.be.a("string");
            await getAuth().setCustomUserClaims(human.uid, { ...claims, agentId: id });
            const credential = await human.signIn();
            const decoded = await getAuth().verifyIdToken(credential.slice("Bearer ".length), true);
            expect(decoded).to.include({
                uid: human.uid,
                agentId: id,
                agentOwnerIncarnation: claims.agentOwnerIncarnation,
            });

            const indexes = getFirestore().collection("userProjects");
            const memberships = async () => ({
                acl: (await p.data())?.accessibleUserIds,
                humanIndex: (await indexes.doc(human.uid).get()).data(),
                agentIndex: (await indexes.doc(id).get()).data(),
            });
            const before = await memberships();
            expect(before.acl).to.deep.equal([member.uid]);
            await p.accept(credential).expect(403);
            expect(await memberships()).to.deep.equal(before);
            await p.accept(credential, id).expect(403);
            expect(await memberships()).to.deep.equal(before);

            // Confirm the same link and active agent are eligible with a human credential.
            await getAuth().setCustomUserClaims(human.uid, claims);
            await p.accept(await human.signIn(), id).expect(200);
            expect((await p.data())?.accessibleUserIds).to.deep.equal([member.uid, id]);
            expect(await index(id)).to.deep.equal([p.projectId]);
        });

        it("grants only the chosen active agent and keeps owner joins and departures independent", async () => {
            const member = await owner();
            const human = await owner();
            const p = await project(member.token);
            const id = await agent(human.token);
            expect(await checkContainerAccess(await agent(member.token), p.projectId)).to.equal(false);
            await p.accept(member.token, id).expect(403);
            const state = (state: string) =>
                request(url).patch(path + "/" + id).set("Authorization", human.token).send({ state }).expect(200);
            await state("suspended");
            await p.accept(human.token, id).expect(403);
            expect((await p.data())?.accessibleUserIds).to.deep.equal([member.uid]);
            await state("active");
            await p.accept(human.token, id).expect(200);
            await p.accept(human.token, id).expect(200);
            expect((await p.data())?.accessibleUserIds).to.deep.equal([member.uid, id]);
            expect(await index(id)).to.deep.equal([p.projectId]);
            expect(await checkContainerAccess(human.uid, p.projectId)).to.equal(false);
            expect(await findAccessibleProjectIds(id)).to.deep.equal([p.projectId]);
            await p.accept(human.token).expect(200);
            expect((await p.data())?.accessibleUserIds).to.deep.equal([member.uid, id, human.uid]);
            await p.leave(human.token);
            expect(await checkContainerAccess(id, p.projectId)).to.equal(true);
            await state("suspended");
            expect(await checkContainerAccess(id, p.projectId)).to.equal(false);
        });

        it("restricts withdrawal to human owner or site admin and preserves the final project and other grants", async () => {
            const member = await owner();
            const human = await owner();
            const admin = await owner();
            const id = await agent(human.token);
            const p = await project(member.token);
            const other = await project(member.token);
            await p.accept(human.token, id).expect(200);
            await other.accept(human.token, id).expect(200);
            const account = getFirestore().collection("agentAccounts").doc(id);
            const original = (await account.get()).data();
            const before = await p.data();
            await p.remove("", id).expect(401);
            await p.remove(member.token, id).expect(403);
            await p.remove(admin.token, id).expect(403);
            const claims = (await getAuth().getUser(human.uid)).customClaims;
            await getAuth().setCustomUserClaims(human.uid, { ...claims, agentId: id, role: "admin" });
            await p.remove(await human.signIn(), id).expect(401);
            await getAuth().setCustomUserClaims(human.uid, claims ?? {});
            expect(await p.data()).to.deep.equal(before);
            expect(await index(id)).to.have.members([p.projectId, other.projectId]);
            await getAuth().setCustomUserClaims(admin.uid, { role: "admin" });
            await p.remove(await admin.signIn(), id).expect(204);
            expect(await p.data()).to.deep.equal({ ...before, accessibleUserIds: [member.uid] });
            expect(await checkContainerAccess(id, p.projectId)).to.equal(false);
            expect(await index(id)).to.deep.equal([other.projectId]);
            await p.accept(human.token, id).expect(200);
            await p.leave(member.token);
            const last = await p.data();
            await p.remove(human.token, id).expect(204);
            expect(await p.data()).to.deep.equal({ ...last, accessibleUserIds: [] });
            expect(await index(id)).to.deep.equal([other.projectId]);
            expect(await checkContainerAccess(id, other.projectId)).to.equal(true);
            expect((await account.get()).data()).to.deep.equal(original);
        });

        for (const external of [true, false]) {
            const cause = external ? "external Firebase owner deletion" : "agent deletion";
            it("denies access before cleanup and reconciles concurrent acceptance after " + cause, async () => {
                const member = await owner();
                const human = await owner();
                const id = await agent(human.token);
                const survivor = await agent(member.token);
                const p = await project(member.token);
                const shared = await project(member.token);
                const racing = await project(member.token);
                await p.accept(human.token, id).expect(200);
                await shared.accept(human.token, id).expect(200);
                await shared.accept(member.token, survivor).expect(200);
                await p.leave(member.token);
                const last = await p.data();
                expect(last?.accessibleUserIds).to.deep.equal([id]);
                expect(await checkContainerAccess(id, p.projectId)).to.equal(true);
                expect(await listAccessibleProjectDescriptors(id)).to.deep.include({
                    projectId: p.projectId,
                    title: p.title,
                });
                const [grant] = await Promise.all([
                    racing.accept(human.token, id),
                    external
                        ? getAuth().deleteUser(human.uid)
                        : request(url).delete(path + "/" + id).set("Authorization", human.token).expect(200),
                ]);
                expect(grant.status).to.be.oneOf([200, 403]);
                expect(await checkContainerAccess(id, p.projectId)).to.equal(false);
                const denial = await getAuthorizedProjectDescriptorForWrite(id, p.projectId).catch(error => error);
                expect(denial).to.have.property("code", "forbidden");
                expect(await listAccessibleProjectDescriptors(id)).to.deep.equal([]);
                expect(await findAccessibleProjectIds(id)).to.deep.equal([]);
                expect(await p.data()).to.deep.equal(last);
                expect(await index(id)).to.include(p.projectId);
                // Drive the deployed scheduler entry point against the same emulators.
                const { reconcileAgentMemberships } = createRequire(import.meta.url)("../../functions/index.js");
                await Promise.all([
                    reconcileAgentMemberships.run({}),
                    racing.accept(human.token, id).expect(403),
                ]);
                await reconcileAgentMemberships.run({});
                expect(await p.data()).to.deep.equal({ ...last, accessibleUserIds: [] });
                expect((await shared.data())?.accessibleUserIds).to.deep.equal([member.uid, survivor]);
                expect((await racing.data())?.accessibleUserIds).to.deep.equal([member.uid]);
                expect(await index(id)).to.deep.equal([]);
                expect(await index(survivor)).to.deep.equal([shared.projectId]);
                await p.accept(human.token, id).expect(403);
            });
        }
    });
});
