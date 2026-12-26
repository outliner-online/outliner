import { constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// The launcher owns admission and the lifetime of the leaf. Never infer a
// partition from TMPDIR, or fall back to unpartitioned allocation on bad input.
export function reviewScratch(env) {
    const {
        AUTO_CODER_REVIEW_SCRATCH: path,
        AUTO_CODER_REVIEW_SLOT: slot,
        AUTO_CODER_REVIEW_SLOT_COUNT: slots,
    } = env;
    if (path === undefined && slot === undefined && slots === undefined) return undefined;
    if (
        !path || !isAbsolute(path) || Buffer.byteLength(path) > 48 || slots !== "16"
        || !/^(?:[0-9]|1[0-5])$/.test(slot)
    ) {
        throw new Error("Invalid review scratch assignment");
    }
    const info = lstatSync(path);
    if (
        !info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o7777) !== 0o700
        || realpathSync.native(path) !== path
    ) {
        throw new Error("Expected a canonical private review scratch directory");
    }
    return { path, slot: Number(slot), slots: Number(slots) };
}

export function pinDirectory(path) {
    return openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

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
