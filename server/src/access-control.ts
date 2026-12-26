import { Firestore, getFirestore, type Transaction } from "firebase-admin/firestore";
import { isAgentId, lookupActiveAgent } from "./agent-accounts.js";
import { getServiceAccount } from "./firebase-init.js";
import { logger } from "./logger.js";

// Ensure admin is initialized (idempotent)
// Initialization is now handled in index.ts calling initializeFirebase()

/**
 * Checks if a user has access to a specific container (project).
 * mirrors logic from functions/index.js
 */
export async function checkContainerAccess(
    userId: string,
    containerId: string,
    // Allow dependency injection for testing
    firestoreInstance?: Firestore,
    tx?: Transaction,
): Promise<boolean> {
    logger.info(`[AccessControl] Checking container access for user: ${userId}, container: ${containerId}`);
    // In test/dev environment, allow access if explicitly allowed or strictly in test mode
    const agent = isAgentId(userId);
    if (!agent && process.env.ALLOW_TEST_ACCESS === "true") {
        logger.warn({ event: "access_check_bypass", userId, containerId, reason: "ALLOW_TEST_ACCESS_ENABLED" });
        return true;
    }

    try {
        const db = firestoreInstance || getFirestore();

        // 1. Check projectUsers collection (project -> users)
        // This is the primary secure method (Source of Truth)
        const ref = db.collection("projectUsers").doc(containerId);
        const projectUserDoc = tx ? await tx.get(ref) : await ref.get();
        if (projectUserDoc.exists) {
            const data = projectUserDoc.data();
            const accessibleUserIds = data?.accessibleUserIds || [];
            const hasAccess = Array.isArray(accessibleUserIds) && accessibleUserIds.includes(userId);

            logger.info(
                `[AccessControl] projectUsers check: docExists=true, hasAccess=${hasAccess}, userIdsCount=${accessibleUserIds.length}`,
            );

            if (hasAccess) {
                if (agent) return !!await lookupActiveAgent(userId, undefined, tx);
                logger.info(`[AccessControl] Access granted via projectUsers collection`);
                return true;
            }
        } else {
            logger.info(`[AccessControl] projectUsers check: docExists=false for container ${containerId}`);
        }

        if (agent) return false;

        // REMOVED: Check userProjects collection (user -> projects)
        // SECURITY: userProjects is writable by users in Firestore rules, so it cannot be trusted for authorization.
        // We must only rely on resource-side permission lists (projectUsers).

        // 2. Check containerUsers collection (Legacy secure)
        const containerUserDoc = await db.collection("containerUsers").doc(containerId).get();
        if (containerUserDoc.exists) {
            const data = containerUserDoc.data();
            if (data?.accessibleUserIds && Array.isArray(data.accessibleUserIds)) {
                if (data.accessibleUserIds.includes(userId)) {
                    return true;
                }
            }
        }

        // REMOVED: Check userContainers collection (Legacy insecure)
        // SECURITY: Same reason as userProjects.

        logger.warn({ event: "access_denied", userId, containerId });
        return false;
    } catch (error) {
        // Log the full error object for debugging, but treat as denied safe-fail
        logger.error({
            event: "access_check_error",
            message: error instanceof Error ? error.message : String(error),
            userId,
            containerId,
        });
        return false;
    }
}

/**
 * Resolve a human-facing project title using the same resource-side ACL data
 * that authorizes reads. Unlike userProjects, projectUsers is not writable by
 * the user, so it is safe as the discovery boundary as well as the ACL source.
 */
export async function findAccessibleProjectIds(
    userId: string,
    firestoreInstance?: Firestore,
): Promise<string[]> {
    try {
        const db = firestoreInstance || getFirestore();

        if (isAgentId(userId)) {
            if (!await lookupActiveAgent(userId)) return [];
            const projects = await db.collection("projectUsers").where("accessibleUserIds", "array-contains", userId)
                .get();
            return projects.docs.map(doc => doc.id);
        }

        const [projectUsersSnapshot, containerUsersSnapshot] = await Promise.all([
            db.collection("projectUsers")
                .where("accessibleUserIds", "array-contains", userId)
                .get(),
            db.collection("containerUsers")
                .where("accessibleUserIds", "array-contains", userId)
                .get(),
        ]);

        const ids = new Set([
            ...projectUsersSnapshot.docs.map(doc => doc.id),
            ...containerUsersSnapshot.docs.map(doc => doc.id),
        ]);

        return Array.from(ids);
    } catch (error) {
        logger.error({
            event: "accessible_project_discovery_error",
            message: error instanceof Error ? error.message : String(error),
            userId,
        });
        return [];
    }
}
