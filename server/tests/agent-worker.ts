import express from "express";
import { initializeApp } from "firebase-admin/app";
import { createAgentRouter } from "../src/agent-accounts.js";
import { createOAuthRouter } from "../src/oauth/oauth-api.js";

if (!process.send || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error("Expected IPC and local Firebase emulators");
}
initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const app = express();
app.use(express.json());
app.use("/api/agents", createAgentRouter());
app.use(createOAuthRouter({ isolatedAgentValidation: true }));
const server = app.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string") process.send!(address.port);
});
