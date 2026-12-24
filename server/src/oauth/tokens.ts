import crypto from "crypto";
import type { Transaction } from "firebase-admin/firestore";
import jwt from "jsonwebtoken";
import { grantSchema, validateAgentGrant } from "./agent-grants.js";
import { getOAuthAccessTokenTtlSeconds, getOAuthIssuer, getOAuthSigningSecret } from "./config.js";
import type { OAuthGrant, VerifiedOAuthAccessToken } from "./types.js";

/**
 * Outliner-minted access tokens are self-contained JWTs (HS256) tied to the
 * approved subject. They never contain Firebase credentials.
 */
export function signAccessToken(
    params: OAuthGrant & {
        ttlSeconds?: number;
    },
): { token: string; expiresIn: number; } {
    const expiresIn = params.ttlSeconds ?? getOAuthAccessTokenTtlSeconds();
    const issuer = getOAuthIssuer();
    const token = jwt.sign(
        {
            ...(params.agentGrant && { agentGrant: params.agentGrant }),
            scope: params.scope,
            client_id: params.clientId,
        },
        getOAuthSigningSecret(),
        {
            subject: params.uid,
            issuer,
            audience: issuer,
            expiresIn,
            jwtid: crypto.randomUUID(),
        },
    );
    return { token, expiresIn };
}

function decodeAccessToken(token: string): jwt.JwtPayload {
    const issuer = getOAuthIssuer();
    return jwt.verify(token, getOAuthSigningSecret(), {
        issuer,
        audience: issuer,
        algorithms: ["HS256"],
    }) as jwt.JwtPayload;
}

export function verifyAccessToken(token: string): VerifiedOAuthAccessToken {
    const decoded = decodeAccessToken(token);
    if (
        // Legacy MCP (including settings and Events) accepts only Firebase subjects.
        "agentGrant" in decoded || "agentId" in decoded || typeof decoded.sub !== "string" || decoded.sub.length > 128
        || typeof decoded.exp !== "number" || !Number.isSafeInteger(decoded.exp * 1000)
        || decoded.exp * 1000 <= Date.now() || !decoded.sub || typeof decoded.scope !== "string"
        || typeof decoded.client_id !== "string"
    ) {
        throw new Error("invalid_token_claims");
    }

    return { uid: decoded.sub, scope: decoded.scope, clientId: decoded.client_id, expiresAtMs: decoded.exp * 1000 };
}

/** A sanitized denial safe to disclose even when the operation's context is protected. */
export class AgentAuthorizationError extends Error {
    constructor() {
        super("Agent authorization is unavailable");
    }
}

/**
 * Agent-only validation for async consumers. Legacy MCP continues to use
 * verifyAccessToken until the agent consumer cutover.
 */
export async function verifyAgentAccessToken(token: string) {
    let decoded: jwt.JwtPayload;
    try {
        decoded = decodeAccessToken(token);
    } catch {
        throw new AgentAuthorizationError();
    }
    const binding = grantSchema.safeParse(decoded.agentGrant).data;
    if (
        !binding || decoded.sub !== binding.agentId || "agentId" in decoded
        || typeof decoded.exp !== "number" || !Number.isSafeInteger(decoded.exp * 1000)
        || typeof decoded.scope !== "string" || typeof decoded.client_id !== "string"
    ) {
        throw new AgentAuthorizationError();
    }
    const grant: OAuthGrant = {
        uid: binding.agentId,
        clientId: decoded.client_id,
        scope: decoded.scope,
        agentGrant: Object.freeze(binding),
    };
    const expiresAtMs = decoded.exp * 1000;
    const assertCurrent = async (tx?: Transaction) => {
        if (expiresAtMs <= Date.now() || !await validateAgentGrant(grant, tx) || expiresAtMs <= Date.now()) {
            throw new AgentAuthorizationError();
        }
    };
    await assertCurrent();
    return Object.freeze({
        uid: grant.uid,
        scope: grant.scope,
        clientId: grant.clientId,
        expiresAtMs,
        agentGrant: grant.agentGrant!,
        assertCurrent,
        async effect<T>(start: () => T): Promise<Awaited<T>> {
            await assertCurrent();
            return await start();
        },
        async disclose<T>(start: () => T): Promise<Awaited<T>> {
            await assertCurrent();
            return await start();
        },
    });
}

export type AgentAuthorization = Awaited<ReturnType<typeof verifyAgentAccessToken>>;

/**
 * Guard success and operation-specific error disclosures after awaited work.
 * Consumers start each effect through authorization.effect at its actual
 * effect boundary and keep their effect receipt/audit independent of disclosure.
 * Disclosure callbacks begin sending synchronously; the guard must be repeated
 * after any additional awaited preparation.
 */
export async function runAgentOperation<T, R>(
    token: string,
    operation: (authorization: AgentAuthorization) => Promise<T>,
    disclose: (result: T) => R,
    discloseError: (error: unknown) => R,
): Promise<R> {
    const authorization = await verifyAgentAccessToken(token);
    let result: T;
    try {
        result = await operation(authorization);
    } catch (error) {
        return await authorization.disclose(() => discloseError(error));
    }
    return await authorization.disclose(() => disclose(result));
}
