import { getLogger } from "../logger";
const logger = getLogger("Yjs");

import type { HocuspocusProvider } from "@hocuspocus/provider";
import { userManager } from "../../auth/UserManager";

// Type for provider that supports token refresh
export type TokenRefreshableProvider = HocuspocusProvider & {
    __wsDisabled?: boolean;
    status?: string;
    configuration?: {
        websocketProvider?: {
            status?: string;
        };
    };
    url?: string;
};

export function refreshAuthAndReconnect(provider: TokenRefreshableProvider, active = () => true): () => Promise<void> {
    return async () => {
        try {
            logger.debug("[tokenRefresh] refreshAuthAndReconnect triggered");
            // IMPORTANT: Do NOT use getIdToken(true) here!
            // This function is triggered by onIdTokenChanged.
            // getIdToken(true) forces a refresh, which triggers onIdTokenChanged again, causing an infinite loop.
            // The token provided here via the SDK's event or cache is already sufficiently fresh.
            if (!active()) return;
            const t = await userManager.auth.currentUser?.getIdToken();
            if (!active()) return;
            logger.debug("[tokenRefresh] Got new token:", !!t);
            // HocuspocusProvider handles token via the token function passed at creation
            // To refresh, we can call sendToken() which will invoke the token function
            // Do not reconnect if WS is disabled (suppressed in test environment)
            if (provider?.__wsDisabled === true) {
                logger.debug("[tokenRefresh] WS disabled, skipping");
                return;
            }
            // If no token (user disconnected), explicitly reconnect
            if (!t) {
                logger.debug("[tokenRefresh] No token, forcing reconnect sequence");
                try {
                    provider.disconnect();
                } catch (_e) {
                    logger.error(_e);
                }
                try {
                    await provider.connect();
                } catch (_e) {
                    logger.error(_e);
                }
                return;
            }

            // No URL patching needed: HocuspocusProvider's `token` is configured as a function
            // (see connection.ts), which it calls fresh on every reconnect and sendToken() call.

            // Check status - if disconnected, just connect (which picks up new token)
            // HocuspocusProvider status getter
            let status = provider.status as string;
            // Fallback for some Hocuspocus versions or test environments where status getter might be missing
            if (!status && provider.configuration?.websocketProvider) {
                status = provider.configuration.websocketProvider.status;
            }
            logger.debug(`[tokenRefresh] Provider status: ${status}`);

            if (status === "connecting") {
                // The in-flight attempt fetches its token via the token function when the
                // socket opens, so it already picks up the fresh token. Aborting here kills
                // the WebSocket mid-handshake, which the browser reports as a console error
                // ("Firefox can't establish a connection ...") on every page load.
                logger.debug("[tokenRefresh] Provider connecting; in-flight attempt picks up the fresh token");
                return;
            }

            if (status === "disconnected") {
                logger.debug("[tokenRefresh] Provider disconnected, ensuring connection with fresh token");
                try {
                    await provider.connect();
                    logger.debug("[tokenRefresh] connect() called");
                } catch (e) {
                    logger.error({ error: e }, "[tokenRefresh] connect() failed:");
                }
                return;
            }

            try {
                logger.debug("[tokenRefresh] Calling provider.sendToken()");
                await provider.sendToken();
                logger.debug("[tokenRefresh] provider.sendToken() success");
            } catch (e) {
                logger.debug("[tokenRefresh] provider.sendToken() failed:", e);
                if (!active()) return;
                // If sendToken fails, try reconnecting
                provider.disconnect();
                logger.debug("[tokenRefresh] Calling provider.connect()");
                await provider.connect();
            }
        } catch (err) {
            logger.error({ error: err }, "[tokenRefresh] Error in refreshAuthAndReconnect:");
        }
    };
}

export function attachTokenRefresh(provider: TokenRefreshableProvider, active = () => true): () => void {
    const handler = refreshAuthAndReconnect(provider, active);
    // Hook into auth state notification to perform re-authentication and reconnection (argument is unused)
    return userManager.addEventListener(() => {
        void handler();
    });
}
