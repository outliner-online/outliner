import { fstatSync, lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export function assertRuntimeDirectory(dir, fd) {
    const original = fstatSync(fd, { bigint: true });
    const current = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
        throw new Error(`Review runtime workspace was moved or replaced: ${dir}`);
    }
}

export function removeRuntimeDirectory(dir, fd) {
    assertRuntimeDirectory(dir, fd);
    // Traverse only the directory pinned at prepare time, even if the
    // checkout entry changes while cleanup is in progress.
    const owned = `/proc/self/fd/${fd}`;
    for (const entry of readdirSync(owned)) {
        rmSync(join(owned, entry), { recursive: true, force: true });
    }
    assertRuntimeDirectory(dir, fd);
    // Only remove the now-empty entry. Never recurse through the checkout path.
    rmdirSync(dir);
}
