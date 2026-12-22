import "./oauth/agent-grants.emulator.js";
import { expect } from "chai";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { type ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import request from "supertest";
import { lookupActiveAgent } from "../src/agent-accounts.js";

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
});
