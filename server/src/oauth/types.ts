export interface OAuthClient {
    clientId: string;
    redirectUris: string[];
    clientName?: string;
    tokenEndpointAuthMethod: "none";
}

export interface PendingAuthorizationRequest {
    id: string;
    clientId: string;
    redirectUri: string;
    state?: string;
    scope: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    createdAt: number;
}

export interface AgentGrant {
    readonly agentId: string;
    readonly ownerUid: string;
    readonly grantId: string;
    readonly approvedGeneration: number;
}

export interface OAuthGrant {
    uid: string;
    clientId: string;
    scope: string;
    agentGrant?: AgentGrant;
}

export interface IssuedAuthorizationCode extends OAuthGrant {
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
    createdAt: number;
}

export interface RefreshTokenRecord extends OAuthGrant {
    tokenHash: string;
    createdAt: number;
    expiresAt: number;
    revoked: boolean;
}

export interface VerifiedOAuthAccessToken {
    expiresAtMs: number;
    uid: string;
    scope: string;
    clientId: string;
}
