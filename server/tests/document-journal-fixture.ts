import { spawnSync } from "node:child_process";
import * as Y from "yjs";
import type { DocumentSubmission } from "../src/document-journal.js";
export const project = "journal-project";
export const room = `projects/${project}`;

export function submission(
    submissionId: string,
    update: Uint8Array,
    overrides: Partial<DocumentSubmission> = {},
): DocumentSubmission {
    return {
        submissionId,
        update,
        actorId: "human-1",
        actorType: "human",
        principal: "uid-1",
        source: "trusted-writer",
        ...overrides,
    };
}

export function change(doc: Y.Doc, mutate: () => void): Uint8Array {
    let update: Uint8Array | undefined;
    doc.once("update", (bytes: Uint8Array) => {
        update = bytes;
    });
    mutate();
    if (!update) throw new Error("Expected update");
    return update;
}

export function purge(file: string, scope: string, target: string, ...options: string[]) {
    return spawnSync(process.execPath, [
        "src/scripts/purge-document.ts",
        file,
        scope,
        target,
        "--permanently-purge",
        ...options,
    ], { encoding: "utf8" });
}
