import { getAuth, type UserRecord } from "firebase-admin/auth";
import { getFirestore, type Transaction } from "firebase-admin/firestore";
import { z } from "zod";

// Firebase UIDs can contain arbitrary prefixes but are limited to 128 characters.
export const agentId = z.string().regex(/^agent:[0-9a-f]{128}$/);
export const name = z.string().trim().min(1);
export const accountSchema = z.object({
    id: agentId,
    ownerUid: z.string().min(1),
    incarnation: z.uuid(),
    name,
    state: z.enum(["active", "suspended", "deleted"]),
    generation: z.number().int().nonnegative(),
});
export type Account = z.infer<typeof accountSchema>;
export type Owner = Pick<Account, "ownerUid" | "incarnation">;
export const accounts = () => getFirestore().collection("agentAccounts");

export function metadata({ incarnation: _, ...account }: Account) {
    return account;
}

export function belongsTo(account: Account, owner: Owner) {
    return account.ownerUid === owner.ownerUid && account.incarnation === owner.incarnation;
}

export function marker(user: UserRecord) {
    return z.uuid().safeParse(user.customClaims?.agentOwnerIncarnation).data;
}

export function isAgentId(id: string) {
    return agentId.safeParse(id).success;
}

export async function lookupAgentAccount(id: string, owner?: Owner, tx?: Transaction) {
    if (!isAgentId(id)) return undefined;
    const ref = accounts().doc(id);
    const account = accountSchema.safeParse((await (tx ? tx.get(ref) : ref.get())).data()).data;
    if (!account || account.id !== id || (owner && !belongsTo(account, owner))) return undefined;
    return account;
}

// An unavailable identity or storage backend must never yield authority.
export async function lookupActiveAgent(id: string, owner?: Owner, tx?: Transaction) {
    try {
        const account = await lookupAgentAccount(id, owner, tx);
        if (!account || account.state !== "active") return undefined;
        if (!await activeOwner(account)) return undefined;
        return metadata(account);
    } catch {
        return undefined;
    }
}

export async function activeOwner(owner: Owner): Promise<boolean> {
    try {
        const user = await getAuth().getUser(owner.ownerUid);
        return !user.disabled && marker(user) === owner.incarnation
            && !("agentId" in (user.customClaims ?? {})) && !("agentGrant" in (user.customClaims ?? {}));
    } catch {
        return false;
    }
}
