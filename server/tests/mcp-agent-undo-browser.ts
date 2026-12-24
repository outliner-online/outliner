import express from "express";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { once } from "node:events";
import request from "supertest";
import { checkContainerAccess } from "../src/access-control.js";
import { createAgentRouter } from "../src/agent-accounts.js";
import { loadConfig } from "../src/config.js";
import { LOCAL_USER_ID } from "../src/local-auth.js";
import { mcpProjectAccess } from "../src/mcp/agent-project-authority.js";
import { CreatePageTool } from "../src/mcp/create-page-tool.js";
import { createMcpRouter } from "../src/mcp/mcp-api.js";
import { OutlinerReadService } from "../src/mcp/outliner-read-service.js";
import { persistAgentApproval } from "../src/oauth/agent-grants.js";
import { signAccessToken } from "../src/oauth/tokens.js";
import { startOnPremServer } from "../src/onprem-server.js";
import { createDocumentStore } from "../src/persistence.js";
import { Project } from "../src/schema/app-schema.js";
import { rpcClient } from "./mcp-create-table-fixture.js";

for (const host of [process.env.FIREBASE_AUTH_EMULATOR_HOST, process.env.FIRESTORE_EMULATOR_HOST]) {
    if (!host || !/^127\.0\.0\.1:\d+$/.test(host)) throw Error("Local Firebase emulators are required");
}
const firebase = initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "outliner-d57b0" });
const projectId = "undo-" + crypto.randomUUID();
const acl = getFirestore().collection("projectUsers").doc(projectId);
const authApp = express().use(express.json()).use("/agents", createAgentRouter());
const sub = crypto.randomUUID();
async function login() {
    const response = await fetch(
        "http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST
            + "/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo",
        {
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
        },
    );
    if (!response.ok) throw Error("Emulated Google sign-in failed");
    return (await response.json()).idToken as string;
}

const backend = await startOnPremServer(loadConfig({
    OUTLINER_DEPLOYMENT_MODE: "onprem",
    PORT: process.argv[2],
    OUTLINER_DATA_DIR: process.argv[3],
    OUTLINER_LOCAL_PASSWORD: process.env.OUTLINER_LOCAL_PASSWORD,
    LOG_LEVEL: "silent",
}));
try {
    await request(authApp).post("/agents/enroll").auth(await login(), { type: "bearer" }).expect(204);
    const token = await login();
    const { getAuth } = await import("firebase-admin/auth");
    const owner = await getAuth().verifyIdToken(token);
    const { body: agent } = await request(authApp).post("/agents").auth(token, { type: "bearer" })
        .send({ name: "Undo editing agent" }).expect(201);
    const grant = {
        uid: agent.id,
        scope: "outliner.read outliner.write",
        clientId: "undo-browser-fixture",
        agentGrant: {
            agentId: agent.id,
            ownerUid: owner.uid,
            grantId: crypto.randomUUID(),
            approvedGeneration: agent.generation,
        },
    };
    if (!await persistAgentApproval(grant, { ownerUid: owner.uid, incarnation: String(owner.agentOwnerIncarnation) })) {
        throw Error("Agent approval failed");
    }
    await acl.set({ accessibleUserIds: [agent.id], title: "Private" });

    const { directory, hocuspocus, persistence } = backend;
    const store = createDocumentStore(persistence);
    await directory.ensureDescriptor(LOCAL_USER_ID, projectId, "Private");
    const project = Project.createInstance("Private");
    const outline = project.addPage("Undo", LOCAL_USER_ID);
    const item = outline.items.addNode(LOCAL_USER_ID);
    item.updateText("Alpha");
    const itemId = item.id;
    await store("projects/" + projectId, project.ydoc);
    const access = mcpProjectAccess(checkContainerAccess);
    const reads = new OutlinerReadService(hocuspocus, access, async () => []);
    const app = express().use(express.json()).use(createMcpRouter(
        reads,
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
        undefined,
        new CreatePageTool(hocuspocus, access, () => store),
        (uid, id, tx) => checkContainerAccess(uid, id, undefined, tx),
    ));
    const mcp = rpcClient(app);
    const bearer = signAccessToken(grant).token;
    process.send!({ itemId });
    await once(process, "message");
    const { result, payload } = await mcp.call("edit_item_text", {
        projectId,
        itemId,
        operationId: "browser-undo",
        edits: [{ oldText: "Alpha", newText: "Beta" }],
    }, { bearer });
    if (result.isError || !payload.applied || payload.text !== "Beta local") {
        throw Error("MCP edit did not preserve the browser's local suffix");
    }
    process.send!({ edited: true });
    await once(process, "disconnect");
} finally {
    await acl.delete();
    await backend.shutdown();
    await deleteApp(firebase);
}
process.exit(0);
