import crypto from "crypto";
import jwt from "jsonwebtoken";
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

export function verifyAccessToken(token: string): VerifiedOAuthAccessToken {
    const issuer = getOAuthIssuer();
    const decoded = jwt.verify(token, getOAuthSigningSecret(), {
        issuer,
        audience: issuer,
        algorithms: ["HS256"],
    }) as jwt.JwtPayload;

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
