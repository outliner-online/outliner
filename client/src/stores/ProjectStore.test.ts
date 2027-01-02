import { beforeEach, describe, expect, it, vi } from "vitest";

const { listAccessibleProjects } = vi.hoisted(() => ({ listAccessibleProjects: vi.fn() }));
vi.mock("../services/projectDirectoryService", () => ({ listAccessibleProjects }));

import { firestoreStore } from "./firestoreStore.svelte";
import { projectStore } from "./projectStore.svelte";

describe("ProjectStore", () => {
    beforeEach(() => projectStore.reset());

    it("retains an empty confirmed directory through reload failure but discards it on reset", async () => {
        listAccessibleProjects.mockRejectedValue(new Error("Directory unavailable"));
        await expect(projectStore.refresh()).rejects.toThrow("Directory unavailable");
        expect(projectStore.isLoaded).toBe(false);
        expect(projectStore.hasDirectorySnapshot).toBe(false);

        listAccessibleProjects.mockResolvedValueOnce([]);
        await projectStore.refresh();
        expect(projectStore.isLoaded).toBe(true);
        expect(projectStore.hasDirectorySnapshot).toBe(true);

        await expect(projectStore.refresh()).rejects.toThrow("Directory unavailable");
        expect(projectStore.isLoaded).toBe(false);
        expect(projectStore.hasDirectorySnapshot).toBe(true);
        expect(projectStore.projects).toEqual([]);

        projectStore.reset();
        expect(projectStore.hasDirectorySnapshot).toBe(false);
    });

    it("uses canonical resource-side descriptors", async () => {
        listAccessibleProjects.mockResolvedValue([
            { projectId: "p1", title: "Test Project 1" },
            { projectId: "p2", title: "Test Project 2" },
        ]);
        await projectStore.refresh();
        expect(projectStore.projects).toEqual([
            { id: "p1", name: "Test Project 1", isDefault: false },
            { id: "p2", name: "Test Project 2", isDefault: false },
        ]);
    });

    it("keeps a confirmed revocation when an older directory response arrives later", async () => {
        const listed = [{ projectId: "private", title: "Private project" }];
        listAccessibleProjects.mockResolvedValueOnce(listed);
        await projectStore.refresh();
        const older = Promise.withResolvers<typeof listed>();
        const newer = Promise.withResolvers<typeof listed>();
        const olderStarted = Promise.withResolvers<void>();
        const newerStarted = Promise.withResolvers<void>();
        listAccessibleProjects.mockImplementationOnce(() => {
            olderStarted.resolve();
            return older.promise;
        }).mockImplementationOnce(() => {
            newerStarted.resolve();
            return newer.promise;
        });
        const olderRefresh = projectStore.refresh();
        await olderStarted.promise;
        const newerRefresh = projectStore.refresh();
        await newerStarted.promise;

        newer.resolve([]);
        await newerRefresh;
        const revokedRevision = projectStore.directoryRevision;
        expect(projectStore.projects).toEqual([]);

        older.resolve(listed);
        await olderRefresh;
        expect(projectStore.projects).toEqual([]);
        expect(projectStore.directoryRevision).toBe(revokedRevision);
        expect(projectStore.hasDirectorySnapshot).toBe(true);
        expect(projectStore.isLoaded).toBe(true);
    });

    it("ignores an omitted project from a request started before the directory reset", async () => {
        const response = Promise.withResolvers<[]>();
        const started = Promise.withResolvers<void>();
        listAccessibleProjects.mockImplementationOnce(() => {
            started.resolve();
            return response.promise;
        });
        const obsoleteRefresh = projectStore.refresh();
        await started.promise;
        projectStore.reset();

        listAccessibleProjects.mockResolvedValueOnce([{ projectId: "private", title: "Private project" }]);
        await projectStore.refresh();
        const revision = projectStore.directoryOmissionRevision;
        response.resolve([]);
        await obsoleteRefresh;
        expect(projectStore.projects.map(project => project.id)).toEqual(["private"]);
        expect(projectStore.hasConflictingOmissionSince("private", revision)).toBe(false);
    });

    it.each(["before", "after"])("publishes a revocation that arrives %s a newer request fails", async order => {
        const listed = [{ projectId: "private", title: "Private project" }];
        listAccessibleProjects.mockResolvedValueOnce(listed);
        await projectStore.refresh();
        const grantRevision = projectStore.directoryRevision;
        const revocation = Promise.withResolvers<typeof listed>();
        const unavailable = Promise.withResolvers<typeof listed>();
        const revocationStarted = Promise.withResolvers<void>();
        const unavailableStarted = Promise.withResolvers<void>();
        listAccessibleProjects.mockImplementationOnce(() => {
            revocationStarted.resolve();
            return revocation.promise;
        }).mockImplementationOnce(() => {
            unavailableStarted.resolve();
            return unavailable.promise;
        });
        const revokingRefresh = projectStore.refresh();
        await revocationStarted.promise;
        const failingRefresh = expect(projectStore.refresh()).rejects.toThrow("Directory unavailable");
        await unavailableStarted.promise;

        async function publishRevocation() {
            revocation.resolve([]);
            await revokingRefresh;
        }
        if (order === "before") await publishRevocation();
        unavailable.reject(new Error("Directory unavailable"));
        await failingRefresh;
        if (order === "after") await publishRevocation();

        expect(projectStore.projects).toEqual([]);
        expect(projectStore.directoryRevision).toBe(grantRevision + 1);
        expect(projectStore.hasDirectorySnapshot).toBe(true);
        expect(projectStore.isLoaded).toBe(false);
        expect(projectStore.error).toBe("Directory unavailable");
    });

    it("merges the per-user default preference without using it as a directory", async () => {
        firestoreStore.setUserProject({
            userId: "test-user",
            defaultProjectId: "p2",
            accessibleProjectIds: ["forged-id"],
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        listAccessibleProjects.mockResolvedValue([
            { projectId: "p1", title: "One" },
            { projectId: "p2", title: "Two" },
        ]);
        await projectStore.refresh();
        expect(projectStore.projects.map(project => [project.id, project.isDefault])).toEqual([
            ["p1", false],
            ["p2", true],
        ]);
    });
});
