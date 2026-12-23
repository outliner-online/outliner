import { type FirebaseApp } from "firebase/app";
import {
    type Auth,
    connectAuthEmulator,
    createUserWithEmailAndPassword,
    getAuth,
    GoogleAuthProvider,
    onIdTokenChanged,
    signInWithEmailAndPassword,
    signInWithPopup,
    signOut,
    type User as FirebaseUser,
} from "firebase/auth";
import { isOnPrem, verifyDeployment } from "../lib/deployment";
import { getEnv } from "../lib/env";
import { getFirebaseApp } from "../lib/firebase-app";
import { getLogger } from "../lib/logger"; // Import log function
import { sessionRevocationKey } from "./accountScope";

const logger = getLogger();

// User information type definition
export interface IUser {
    id: string;
    name: string;
    email?: string;
    photoURL?: string;
    providerIds?: string[];
}

// Authentication result type definition
export interface IAuthResult {
    user: IUser;
}

// Authentication event listener type definition
type AuthEventListener = (result: IAuthResult | null) => void;

export class UserManager {
    private apiBaseUrl = getEnv("VITE_FIREBASE_FUNCTIONS_URL", import.meta.env.DEV ? "http://localhost:57000" : "");
    private _app: FirebaseApp | null = null;
    private _auth: Auth | null = null;

    private listeners: AuthEventListener[] = [];
    private unsubscribeAuth: (() => void) | null = null;
    private localUser: IUser | null = null;
    private authGeneration = 0;
    private localAuthError: string | undefined;
    private lastPrincipal: string | null | undefined;

    // A revocation hint only. A tab may still have the old Firebase user while
    // the SDK propagates a sign-out or switch through its own IndexedDB.
    private revokePreviousSession(next: string | null): void {
        const previous = this.lastPrincipal;
        this.lastPrincipal = next;
        if (previous === undefined || previous === next || typeof window === "undefined") return;
        try {
            window.localStorage.setItem(sessionRevocationKey(previous), crypto.randomUUID());
        } catch {
            // Storage may be disabled. Firebase's auth events still invalidate local consumers.
        }
    }

    private async disarmPushEnrollmentBeforeSignIn(): Promise<void> {
        if (typeof window === "undefined") return;
        const { BrowserPushRegistration } = await import("../services/notifications/browserPushRegistration");
        const enrollment = new BrowserPushRegistration();
        await enrollment.disable();
        if (enrollment.detail === "Could not verify local disarm") throw new Error(enrollment.detail);
        if (enrollment.status === "incomplete") {
            logger.warn({ detail: enrollment.detail }, "Web Push cleanup incomplete before sign-in");
        }
    }

    getLocalAuthError(): string | undefined {
        return this.localAuthError;
    }

    // Determine if it is a development environment
    private isDevelopment = (typeof import.meta !== "undefined" && import.meta.env?.DEV) || false;

    /**
     * Lazily initialize Firebase app instance
     * Prevent duplicate initialization in SSR environment
     */
    private get app(): FirebaseApp {
        if (!this._app) {
            this._app = getFirebaseApp();
        }
        return this._app;
    }

    /**
     * Lazily initialize Firebase Auth instance
     */
    get auth(): Auth {
        if (isOnPrem) throw new Error("Firebase Auth is unavailable in on-premises deployments");
        if (!this._auth) {
            this._auth = getAuth(this.app);
        }
        return this._auth;
    }

    /**
     * Get API Base URL
     */
    get functionsUrl(): string {
        return this.apiBaseUrl;
    }

    constructor() {
        logger.debug({}, "Initializing...");

        // Set globally for access in test environment
        if (typeof window !== "undefined") {
            Object.assign(window, { __USER_MANAGER__: this });
        }

        // Initialize the selected deployment's auth listener asynchronously.
        this.initAuthListenerAsync();

        if (isOnPrem) return;

        // Detect test environment
        const isTestEnv = (typeof import.meta !== "undefined" && import.meta.env?.MODE === "test")
            || (typeof process !== "undefined" && process.env?.NODE_ENV === "test")
            || (typeof import.meta !== "undefined" && import.meta.env?.VITE_IS_TEST === "true")
            || (typeof window !== "undefined" && window.localStorage?.getItem?.("VITE_IS_TEST") === "true");

        // Never use emulator in production environment
        const isProduction = !(typeof import.meta !== "undefined" && import.meta.env?.DEV)
            && (typeof import.meta !== "undefined" && import.meta.env?.MODE) === "production";
        const useEmulatorInLocalStorage = typeof window !== "undefined"
            && window.localStorage?.getItem("VITE_USE_FIREBASE_EMULATOR") === "true";

        // Enforce isTestEnv to false in production
        const finalIsTestEnv = isProduction ? false : isTestEnv;

        // Set useEmulator to true if any of isTestEnv is true
        let useEmulator = isProduction ? false : (finalIsTestEnv
            || (typeof import.meta !== "undefined" && import.meta.env?.VITE_USE_FIREBASE_EMULATOR === "true")
            || useEmulatorInLocalStorage);

        logger.debug({
            isTestEnv: finalIsTestEnv,
            isProduction,
            useEmulator,
            VITE_USE_FIREBASE_EMULATOR: import.meta.env?.VITE_USE_FIREBASE_EMULATOR,
            VITE_IS_TEST: import.meta.env?.VITE_IS_TEST,
            MODE: import.meta.env?.MODE,
            DEV: import.meta.env?.DEV,
        }, "[DEBUG] UserManager Init");

        if (isProduction && useEmulator) {
            logger.warn("[DEBUG] Production && Emulator detected. Disabling...");
            logger.warn("Firebase Emulator is enabled in production. Disabling emulator to prevent crash.");
            useEmulator = false;
        }

        // Determine if it is a server-side rendering environment
        const isSSR = typeof window === "undefined";

        // Connect to Firebase Auth Emulator
        if (useEmulator) {
            logger.info({}, "Connecting to Auth emulator");
            try {
                const connected = this.connectToFirebaseEmulator();
                if (connected) {
                    logger.info({}, "Successfully connected to Auth emulator");
                    // Automatically login with test user in test environment
                    this._setupMockUser(useEmulator);
                } else {
                    // If emulator connection fails
                    const error = new Error("Failed to connect to Firebase Auth emulator");
                    logger.error(
                        { error: error as Error },
                        "Failed to connect to Auth emulator, authentication may not work",
                    );

                    // Do not throw error in SSR environment (allow client-side retry)
                    if (!isSSR) {
                        if (isTestEnv) {
                            logger.warn(
                                "[UserManager] Emulator connection failed in Test mode. Continuing in offline/mock mode.",
                            );
                            this.isMockMode = true;
                        } else {
                            throw error;
                        }
                    } else {
                        logger.info({}, "Running in SSR environment, will retry connection on client side");
                    }
                }
            } catch (err) {
                // If unable to connect to emulator
                logger.error({ error: err as Error }, "Failed to connect to Auth emulator");

                // Do not throw error in SSR environment
                if (!isSSR) {
                    if (isTestEnv) {
                        logger.warn(
                            "[UserManager] Emulator connection failed in Test mode. Continuing in offline/mock mode.",
                        );
                        this.isMockMode = true;
                    } else {
                        throw err;
                    }
                } else {
                    logger.info({}, "Running in SSR environment, will retry connection on client side");
                }
            }
        }
    }

    // Connect to Firebase Auth Emulator
    private connectToFirebaseEmulator(): boolean {
        try {
            // Get connection info from environment variables (default is localhost:59099)
            const host = (typeof import.meta !== "undefined" && import.meta.env?.VITE_FIREBASE_EMULATOR_HOST)
                || "localhost";
            const port = parseInt(
                (typeof import.meta !== "undefined" && import.meta.env?.VITE_AUTH_EMULATOR_PORT) || "59099",
                10,
            );

            logger.info(`Connecting to Firebase Auth emulator at ${host}:${port}`);
            connectAuthEmulator(this.auth, `http://${host}:${port}`, { disableWarnings: true });
            logger.info(`Successfully connected to Firebase Auth emulator at ${host}:${port}`);
            return true;
        } catch (err) {
            logger.error({ error: err as Error }, "Error connecting to Firebase Auth emulator");
            return false;
        }
    }

    // Setup user for test environment
    private async _setupMockUser(useEmulator: boolean) {
        const isTestEnv = (typeof import.meta !== "undefined" && import.meta.env?.MODE === "test")
            || (typeof process !== "undefined" && process.env?.NODE_ENV === "test")
            || (typeof import.meta !== "undefined" && import.meta.env?.VITE_IS_TEST === "true")
            || (typeof window !== "undefined" && window.localStorage?.getItem?.("VITE_IS_TEST") === "true");
        const isProduction = !(typeof import.meta !== "undefined" && import.meta.env?.DEV)
            && (typeof import.meta !== "undefined" && import.meta.env?.MODE) === "production";

        // Use Firebase email/password auth for E2E tests
        if (isTestEnv && !isProduction && useEmulator) {
            logger.info(
                {},
                "[UserManager] E2E test environment detected, using Firebase auth emulator with test account",
            );
            logger.info({}, "[UserManager] Attempting E2E test login with test@example.com");

            // Login with test user
            try {
                await signInWithEmailAndPassword(this.auth, "test@example.com", "password");
                logger.info({}, "[UserManager] Test user login successful");
            } catch (error) {
                logger.error({ error: error as Error }, "[UserManager] Test user login failed");

                // Attempt to create user if not exists
                try {
                    // Attempt to create a mock test user for local environment
                    logger.info({}, "[UserManager] Attempting to create test user");
                    await createUserWithEmailAndPassword(this.auth, "test@example.com", "password");
                    logger.info({}, "[UserManager] Test user created and logged in successfully");
                } catch (createError) {
                    logger.error({ error: createError as Error }, "[UserManager] Failed to create test user");
                }
            }
        } else if (isProduction) {
            logger.warn("[UserManager] _setupMockUser called in production. This should not happen.");
        }
    }

    // User sign-in process
    private async handleUserSignedIn(firebaseUser: FirebaseUser): Promise<void> {
        try {
            logger.debug({ uid: firebaseUser.uid }, "handleUserSignedIn started");

            // Create user object
            const providerIds = firebaseUser.providerData
                .map(info => info?.providerId)
                .filter((id): id is string => !!id);
            if (providerIds.length === 0 && firebaseUser.providerId) {
                providerIds.push(firebaseUser.providerId);
            }

            const user: IUser = {
                id: firebaseUser.uid,
                name: firebaseUser.displayName || "Anonymous User",
                email: firebaseUser.email || undefined,
                photoURL: firebaseUser.photoURL || undefined,
                providerIds: providerIds.length > 0 ? providerIds : undefined,
            };

            logger.info({
                userId: user.id,
                listenerCount: this.listeners.length,
            }, "Notifying listeners of successful authentication");

            // Notify listeners of authentication result
            this.notifyListeners({
                user,
            });

            logger.debug({}, "handleUserSignedIn completed successfully");
        } catch (error) {
            logger.error({ error: error as Error }, "Error handling user sign in");
            // Treat as authentication failure if error occurs
            this.notifyListeners(null);
        }
    }

    // User sign-out process
    private handleUserSignedOut(): void {
        logger.debug({}, "User signed out");
        this.notifyListeners(null);
    }

    private isMockMode = false;

    // Update getCurrentUser
    public getCurrentUser(): IUser | null {
        if (isOnPrem) return this.localUser;
        if (this.isMockMode) {
            return {
                id: "test-user",
                name: "Test User",
                email: "test@example.com",
            };
        }
        const firebaseUser = this.auth.currentUser;
        if (!firebaseUser) return null;
        // ... existing logic ...
        const providerIds = firebaseUser.providerData
            .map(info => info?.providerId)
            .filter((id): id is string => !!id);
        if (providerIds.length === 0 && firebaseUser.providerId) {
            providerIds.push(firebaseUser.providerId);
        }

        return {
            id: firebaseUser.uid,
            name: firebaseUser.displayName || "Anonymous User",
            email: firebaseUser.email || undefined,
            photoURL: firebaseUser.photoURL || undefined,
            providerIds: providerIds.length > 0 ? providerIds : undefined,
        };
    }

    // Update initAuthListenerAsync
    private async initAuthListenerAsync(): Promise<void> {
        if (isOnPrem) {
            const generation = this.authGeneration;
            try {
                await verifyDeployment();
                const response = await fetch("/api/local-auth/session", { credentials: "same-origin" });
                if (generation !== this.authGeneration) return;
                if (response.status === 401) {
                    this.localAuthError = undefined;
                    this.localUser = null;
                    this.notifyListeners(null);
                    return;
                }
                if (!response.ok) throw new Error(`Session restoration failed (${response.status})`);
                const result = await response.json() as IAuthResult;
                if (generation !== this.authGeneration) return;
                if (result.user?.id !== "local-user" || result.user.name !== "Local User") {
                    throw new Error("Local server returned an invalid identity");
                }
                this.localUser = result.user;
                this.localAuthError = undefined;
                this.notifyListeners(result);
            } catch (error) {
                if (generation === this.authGeneration) {
                    logger.error({ error }, "Failed to restore local session");
                    this.localAuthError = error instanceof Error ? error.message : "Local server unavailable";
                    this.localUser = null;
                    this.notifyListeners(null);
                }
            }
            return;
        }
        if (this.isMockMode) {
            logger.info({}, "[UserManager] Mock Mode: Simulating user sign-in");
            // Simulate async delay
            setTimeout(() => {
                const mockUser: IUser = {
                    id: "test-user",
                    name: "Test User",
                    email: "test@example.com",
                };
                this.notifyListeners({ user: mockUser });
            }, 100);
            return;
        }

        try {
            // Ensure Firebase app and auth are initialized
            const auth = this.auth;
            // ... existing logic ...
            logger.debug({}, "Firebase Auth initialized, setting up listener");

            this.unsubscribeAuth = onIdTokenChanged(auth, async firebaseUser => {
                // ... existing logic ...
                logger.debug({
                    hasUser: !!firebaseUser,
                    userId: firebaseUser?.uid,
                    email: firebaseUser?.email,
                }, "onIdTokenChanged triggered");

                if (firebaseUser) {
                    logger.info({ userId: firebaseUser.uid }, "User signed in/token refreshed via onIdTokenChanged");
                    await this.handleUserSignedIn(firebaseUser);
                } else {
                    logger.info({}, "User signed out via onIdTokenChanged");
                    this.handleUserSignedOut();
                }
            });
        } catch (error) {
            // ... existing catch ...
            // If invalid-api-key happens here, catch it?
            // But I'm preventing it by checking isMockMode first.
            logger.error({ error: error as Error }, "Failed to initialize auth listener");
        }
    }

    // Login with Google
    public async loginWithGoogle(): Promise<void> {
        if (isOnPrem) throw new Error("Google login is unavailable in this deployment");
        try {
            await this.disarmPushEnrollmentBeforeSignIn();
            const provider = new GoogleAuthProvider();
            await signInWithPopup(this.auth, provider);
            // Auth state changes are detected by onAuthStateChanged
        } catch (error) {
            logger.error({ error: error as Error }, "[UserManager] Google login error");
            throw error;
        }
    }

    // Login with email and password (for development)
    public async loginWithEmailPassword(email: string, password: string): Promise<void> {
        if (isOnPrem) {
            await this.loginWithLocalPassword(password);
            return;
        }
        if (this.isMockMode) {
            logger.info({}, "[UserManager] Mock Mode: Simulating email/password login");
            const user: IUser = { id: "test-user", name: "Test User", email };
            this.notifyListeners({ user });
            return;
        }
        try {
            await this.disarmPushEnrollmentBeforeSignIn();
            logger.info(`[UserManager] Attempting email/password login for: ${email}`);
            logger.debug(
                { state: this.auth.currentUser ? "authenticated" : "not authenticated" },
                "[UserManager] Current auth state",
            );

            // In development environment
            if (this.isDevelopment) {
                try {
                    // Try standard Firebase authentication first
                    logger.debug({}, "[UserManager] Calling signInWithEmailAndPassword");
                    const userCredential = await signInWithEmailAndPassword(this.auth, email, password);
                    logger.info({
                        userId: userCredential.user.uid,
                    }, "[UserManager] Email/password login successful via Firebase Auth");
                    return;
                } catch (firebaseError) {
                    const errorObj = firebaseError as { message?: string; code?: string; };
                    logger.warn({ message: errorObj.message }, "[UserManager] Firebase Auth login failed:");

                    // Attempt to create user if not exists
                    if (errorObj.code === "auth/user-not-found") {
                        try {
                            logger.info({}, "[UserManager] User not found, attempting to create user");
                            const userCredential = await createUserWithEmailAndPassword(this.auth, email, password);
                            logger.info({
                                userId: userCredential.user.uid,
                            }, "[UserManager] New user created and logged in successfully");
                            return;
                        } catch (createError) {
                            logger.error({ error: createError as Error }, "[UserManager] Failed to create new user");
                        }
                    }
                    // Throw original error if all methods fail
                    throw firebaseError;
                }
            } else {
                // Use only standard Firebase authentication in production
                logger.debug({}, "[UserManager] Production environment, using Firebase Auth only");
                await signInWithEmailAndPassword(this.auth, email, password);
            }
        } catch (error) {
            logger.error({ error: error as Error }, "[UserManager] Email/password login error");
            throw error;
        }
    }

    // Logout
    public async logout(): Promise<void> {
        if (isOnPrem) {
            ++this.authGeneration;
            this.localUser = null;
            this.localAuthError = undefined;
            this.notifyListeners(null);
            const response = await fetch("/api/local-auth/logout", {
                method: "POST",
                credentials: "same-origin",
            });
            if (!response.ok) throw new Error(`Logout failed (${response.status})`);
            return;
        }
        if (this.isMockMode) {
            this.notifyListeners(null);
            return;
        }
        try {
            // Every app-managed cloud logout crosses the durable enrollment
            // boundary. The localStorage hint is only informational and must
            // never decide whether the authoritative IndexedDB disarm runs.
            if (typeof window !== "undefined") {
                const { BrowserPushRegistration } = await import("../services/notifications/browserPushRegistration");
                const enrollment = new BrowserPushRegistration();
                await enrollment.disable();
                if (enrollment.detail === "Could not verify local disarm") throw new Error(enrollment.detail);
                if (enrollment.status === "incomplete") {
                    logger.warn({ detail: enrollment.detail }, "Web Push cleanup incomplete during logout");
                }
            }
            await signOut(this.auth);
            // Logout process is detected by onAuthStateChanged
        } catch (error) {
            logger.error({ error: error as Error }, "[UserManager] Logout error");
            throw error;
        }
    }

    // Add authentication event listener
    public addEventListener(listener: AuthEventListener): () => void {
        this.listeners.push(listener);

        // Notify immediately if already authenticated (FluidToken not needed)
        if (isOnPrem) {
            if (this.localUser) listener({ user: this.localUser });
        } else if (this.isMockMode) {
            const user = this.getCurrentUser();
            if (user) listener({ user });
        } else if (this.auth.currentUser) {
            const user = this.getCurrentUser();
            if (user) {
                logger.debug({
                    userId: user.id,
                }, "addEventListener: User already authenticated, notifying immediately");
                listener({
                    user,
                });
            }
        }

        // Return function to remove listener
        return () => {
            const index = this.listeners.indexOf(listener);
            if (index !== -1) {
                this.listeners.splice(index, 1);
            }
        };
    }

    // Notify listeners of auth state change
    private notifyListeners(authResult: IAuthResult | null): void {
        this.revokePreviousSession(authResult?.user.id ?? null);
        // A listener can unsubscribe itself while disposing a room on an account change.
        for (const listener of [...this.listeners]) {
            listener(authResult);
        }
    }

    // Manually notify listeners (for debug)
    public manualNotifyListeners(authResult: IAuthResult | null): void {
        this.notifyListeners(authResult);
    }
    public isAuthenticated(): boolean {
        return isOnPrem ? this.localUser !== null : this.isMockMode || !!this.auth.currentUser;
    }

    // Dispose
    public dispose(): void {
        if (this.unsubscribeAuth) {
            this.unsubscribeAuth();
            this.unsubscribeAuth = null;
        }
        this.listeners = [];
    }

    // For test and dev: Explicitly refresh ID token and notify listeners
    public async refreshToken(): Promise<void> {
        if (isOnPrem) return;
        try {
            const current = this.auth.currentUser;
            if (!current) {
                logger.warn("[UserManager] refreshToken called without currentUser");
                return;
            }
            // force refresh
            await current.getIdToken(true);
            if (current !== this.auth.currentUser) return;
            const user = this.getCurrentUser();
            if (user) {
                // Notification updates provider auth params via attachTokenRefresh
                this.notifyListeners({ user });
            }
        } catch (err) {
            logger.error({ error: err as Error }, "[UserManager] refreshToken failed");
        }
    }

    public async loginWithLocalPassword(password: string): Promise<void> {
        if (!isOnPrem) throw new Error("Local password login is unavailable in cloud deployments");
        const generation = ++this.authGeneration;
        await verifyDeployment();
        const response = await fetch("/api/local-auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password }),
        });
        if (!response.ok) {
            throw new Error(response.status === 401 ? "Incorrect password" : `Login failed (${response.status})`);
        }
        const result = await response.json() as IAuthResult;
        if (result.user?.id !== "local-user" || result.user.name !== "Local User") {
            throw new Error("Local server returned an invalid identity");
        }
        if (generation !== this.authGeneration) return;
        this.localUser = result.user;
        this.localAuthError = undefined;
        this.notifyListeners(result);
    }

    public invalidateLocalSession(): void {
        if (!isOnPrem) return;
        ++this.authGeneration;
        this.localUser = null;
        this.localAuthError = undefined;
        this.notifyListeners(null);
    }
}

export const userManager = new UserManager();

if (process.env.NODE_ENV === "test") {
    if (typeof window !== "undefined") {
        Object.assign(window, { __USER_MANAGER__: userManager });
    }
}
