import { Router } from "express";
import { getFirestore, type Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { activeOwner, agentId, lookupActiveAgent, lookupAgentAccount, type Owner } from "../agent-authority.js";
import type { OAuthGrant } from "./types.js";

export const grantSchema = z.object({
    agentId,
    ownerUid: z.string().min(1).max(128),
    grantId: z.uuid(),
    approvedGeneration: z.number().int().nonnegative(),
});

const recordSchema = grantSchema.extend({
    incarnation: z.uuid(),
    clientId: z.string().min(1),
    scope: z.string(),
    revoked: z.boolean(),
    clientLabel: z.string().optional(),
});
type GrantRecord = z.infer<typeof recordSchema>;
const grants = () => getFirestore().collection("oauthAgentGrants");

export async function persistAgentApproval(grant: OAuthGrant, owner: Owner, clientLabel?: string) {
    const binding = grantSchema.parse(grant.agentGrant);
    if (binding.ownerUid !== owner.ownerUid || binding.agentId !== grant.uid) return false;
    const record = recordSchema.parse({
        ...binding,
        incarnation: owner.incarnation,
        clientId: grant.clientId,
        scope: grant.scope,
        revoked: false,
        ...(clientLabel && { clientLabel }),
    });
    const ref = grants().doc(binding.grantId);
    return getFirestore().runTransaction(async tx => {
        const agent = await lookupActiveAgent(binding.agentId, owner, tx);
        if (!agent || agent.generation !== binding.approvedGeneration) return false;
        tx.create(ref, record);
        return true;
    });
}

/** Exact durable binding and present owner/account authority, including within token rotation. */
export async function validateAgentGrant(grant: OAuthGrant, tx?: Transaction): Promise<boolean> {
    const binding = grantSchema.safeParse(grant.agentGrant).data;
    if (!binding || grant.uid !== binding.agentId) return false;
    try {
        if (!tx) return await getFirestore().runTransaction(transaction => validateAgentGrant(grant, transaction));
        const ref = grants().doc(binding.grantId);
        const record = recordSchema.safeParse((await tx.get(ref)).data()).data;
        if (
            !record || record.revoked || record.grantId !== binding.grantId
            || record.agentId !== binding.agentId || record.ownerUid !== binding.ownerUid
            || record.approvedGeneration !== binding.approvedGeneration
            || record.clientId !== grant.clientId || record.scope !== grant.scope
        ) return false;
        const agent = await lookupActiveAgent(record.agentId, record, tx);
        return !!agent && agent.generation === record.approvedGeneration;
    } catch {
        return false;
    }
}

function owned(record: GrantRecord, owner: Owner) {
    return record.ownerUid === owner.ownerUid && record.incarnation === owner.incarnation;
}

async function metadata(record: GrantRecord) {
    const account = await lookupAgentAccount(record.agentId, record);
    if (!account) return undefined;
    const active = account.state === "active" && account.generation === record.approvedGeneration;
    return {
        grantId: record.grantId,
        ...(record.clientLabel && { clientLabel: record.clientLabel }),
        status: record.revoked ? "revoked" : active ? "active" : "invalidated",
    };
}

/** Mounted behind the authenticated agent owner router. */
export function createGrantManagementRouter() {
    const router = Router();
    router.get("/", async (_req, res) => {
        const owner: Owner = res.locals.owner;
        try {
            const snapshot = await grants().where("ownerUid", "==", owner.ownerUid).get();
            const records = snapshot.docs.flatMap(doc => {
                const record = recordSchema.safeParse(doc.data()).data;
                return record && record.grantId === doc.id && owned(record, owner) ? [record] : [];
            });
            const result = await Promise.all(records.map(metadata));
            if (!await activeOwner(owner)) return res.sendStatus(403);
            return res.json(result.filter(record => record !== undefined));
        } catch {
            return res.sendStatus(503);
        }
    });
    router.get("/:id", async (req, res) => {
        const owner: Owner = res.locals.owner;
        if (!z.uuid().safeParse(req.params.id).success) return res.sendStatus(404);
        try {
            const record = recordSchema.safeParse((await grants().doc(req.params.id).get()).data()).data;
            if (!record || record.grantId !== req.params.id || !owned(record, owner)) return res.sendStatus(404);
            const result = await metadata(record);
            if (!result) return res.sendStatus(404);
            if (!await activeOwner(owner)) return res.sendStatus(403);
            return res.json(result);
        } catch {
            return res.sendStatus(503);
        }
    });
    router.delete("/:id", async (req, res) => {
        const owner: Owner = res.locals.owner;
        if (!z.uuid().safeParse(req.params.id).success) return res.sendStatus(404);
        try {
            const ref = grants().doc(req.params.id);
            const revoked = await getFirestore().runTransaction(async tx => {
                const record = recordSchema.safeParse((await tx.get(ref)).data()).data;
                if (!record || record.grantId !== req.params.id || !owned(record, owner)) return false;
                if (!await lookupAgentAccount(record.agentId, owner, tx) || !await activeOwner(owner)) return false;
                tx.update(ref, { revoked: true });
                return true;
            });
            return res.sendStatus(revoked ? 204 : 404);
        } catch {
            return res.sendStatus(503);
        }
    });
    return router;
}
