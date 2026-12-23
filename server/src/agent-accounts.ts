import { Router } from "express";
import { getAuth, type UserRecord } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";

// Firebase UIDs can contain arbitrary prefixes but are limited to 128 characters.
export const agentId = z.string().regex(/^agent:[0-9a-f]{128}$/);
const name = z.string().trim().min(1);
const accountSchema = z.object({
    id: agentId,
    ownerUid: z.string().min(1),
    incarnation: z.uuid(),
    name,
    state: z.enum(["active", "suspended", "deleted"]),
    generation: z.number().int().nonnegative(),
});
type Account = z.infer<typeof accountSchema>;
type Owner = Pick<Account, "ownerUid" | "incarnation">;
const accounts = () => getFirestore().collection("agentAccounts");

function metadata({ incarnation: _, ...account }: Account) {
    return account;
}

function belongsTo(account: Account, owner: Owner) {
    return account.ownerUid === owner.ownerUid && account.incarnation === owner.incarnation;
}

function marker(user: UserRecord) {
    return z.uuid().safeParse(user.customClaims?.agentOwnerIncarnation).data;
}

// Enrollment is idempotent. Serialize initial claim assignment across server
// instances. Firebase drops the claim on deletion, even for immediate UID reuse.
// The lock document is never a source of identity or authority.
async function enroll(uid: string) {
    const db = getFirestore();
    const lock = db.collection("agentEnrollment").doc(Buffer.from(uid).toString("base64url"));
    await db.runTransaction(async tx => {
        await tx.get(lock);
        const user = await getAuth().getUser(uid);
        if (user.disabled || marker(user)) return;
        await getAuth().setCustomUserClaims(uid, { ...user.customClaims, agentOwnerIncarnation: randomUUID() });
        tx.set(lock, { enrolled: true });
    });
}

export function isAgentId(id: string) {
    return agentId.safeParse(id).success;
}

// An unavailable identity or storage backend must never yield authority.
export async function lookupActiveAgent(id: string, owner?: Owner) {
    if (!isAgentId(id)) return undefined;
    try {
        const account = accountSchema.parse((await accounts().doc(id).get()).data());
        if (account.id !== id || account.state !== "active") return undefined;
        if (owner && !belongsTo(account, owner)) return undefined;
        const user = await getAuth().getUser(account.ownerUid);
        if (user.disabled || marker(user) !== account.incarnation) return undefined;
        return metadata(account);
    } catch {
        return undefined;
    }
}

type Change = { name: string; } | { state: Account["state"]; };

async function changeAgent(owner: Owner, id: string, change: Change) {
    if (!isAgentId(id)) return undefined;
    const ref = accounts().doc(id);
    return getFirestore().runTransaction(async tx => {
        const account = accountSchema.safeParse((await tx.get(ref)).data()).data;
        if (!account || account.id !== id || !belongsTo(account, owner) || account.state === "deleted") {
            return undefined;
        }
        if ("state" in change && change.state !== account.state && change.state !== "active") {
            account.generation++;
        }
        const updated = accountSchema.parse({ ...account, ...change });
        tx.set(ref, updated);
        return metadata(updated);
    });
}

export function createAgentRouter() {
    const router = Router();
    router.use(async (req, res, next) => {
        res.set("Cache-Control", "no-store");
        const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (!token) return res.sendStatus(401);
        try {
            const claims = await getAuth().verifyIdToken(token, true);
            if (claims.firebase.sign_in_provider === "anonymous" || claims.agentId || claims.firebase.tenant) {
                return res.sendStatus(403);
            }
            const user = await getAuth().getUser(claims.uid);
            if (user.disabled) return res.sendStatus(403);
            if (req.method === "POST" && req.path === "/enroll") {
                await enroll(user.uid);
                return res.sendStatus(204);
            }
            // Require a refreshed ID token after enrollment. A token from a
            // deleted account cannot manage the new user's agents either.
            const incarnation = marker(user);
            if (!incarnation || claims.agentOwnerIncarnation !== incarnation) return res.sendStatus(403);
            res.locals.owner = { ownerUid: user.uid, incarnation };
        } catch {
            return res.sendStatus(401);
        }
        return next();
    });

    router.post("/", async (req, res) => {
        const parsed = name.safeParse(req.body?.name);
        if (!parsed.success) return res.sendStatus(400);
        const account = accountSchema.parse({
            ...res.locals.owner,
            id: "agent:" + randomBytes(64).toString("hex"),
            name: parsed.data,
            state: "active",
            generation: 0,
        });
        await accounts().doc(account.id).create(account);
        return res.status(201).json(metadata(account));
    });

    router.get("/", async (_req, res) => {
        const owner: Owner = res.locals.owner;
        const result = await accounts().where("ownerUid", "==", owner.ownerUid).get();
        const owned = result.docs.map(doc => accountSchema.parse(doc.data())).filter(a => belongsTo(a, owner));
        res.json(owned.map(metadata));
    });

    router.patch("/:id", async (req, res) => {
        const change = z.union([
            z.strictObject({ name }),
            z.strictObject({ state: z.enum(["active", "suspended"]) }),
        ]).safeParse(req.body);
        if (!change.success) return res.sendStatus(400);
        const updated = await changeAgent(res.locals.owner, req.params.id, change.data);
        return updated ? res.json(updated) : res.sendStatus(404);
    });

    router.delete("/:id", async (req, res) => {
        const deleted = await changeAgent(res.locals.owner, req.params.id, { state: "deleted" });
        return deleted ? res.json(deleted) : res.sendStatus(404);
    });
    return router;
}
