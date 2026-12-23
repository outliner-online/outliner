import Database from "better-sqlite3";
import { closeSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";

// A directory mount carries both files. A single-file bind mount can put
// another lock file (and another SQLite WAL) beside the same physical source.
function checkFile(path: string) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || path.trim() !== path) throw new Error("Unsafe SQLite path");
    if (process.platform === "linux") {
        const mounted = readFileSync("/proc/self/mountinfo", "utf8").split("\n").some(line =>
            line.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))) === path
        );
        if (mounted) throw new Error("Mount the SQLite directory, not an individual file");
    }
}

function ensureFile(path: string) {
    try {
        closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
}

/** Keep a rollback-mode SQLite lock for the entire lifetime of the source
 * connection. The empty sidecar is never unlinked. Process death releases
 * the kernel locks without any stale PID or timeout recovery protocol. */
export function openDocumentDatabase(file: string, maintenance = false): Database.Database {
    if (!maintenance && file === ":memory:") return new Database(file);
    if (!file || file.startsWith("file:") || file.trim() !== file) throw new Error("Invalid SQLite path");
    if (!maintenance) ensureFile(file);
    const path = realpathSync.native(file);
    checkFile(path);
    const sidecar = path + ".maintenance";
    ensureFile(sidecar);
    checkFile(sidecar);
    const fence = new Database(sidecar, { fileMustExist: true, timeout: 0 });
    try {
        if (fence.pragma("journal_mode", { simple: true }) !== "delete") {
            throw new Error("Unsafe maintenance lock mode");
        }
        // BEGIN alone is deferred. Force a real read lock, even on an empty file.
        fence.exec(maintenance ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
        const db = new Database(path, { fileMustExist: true });
        const close = db.close.bind(db);
        db.close = () => {
            close();
            fence.close();
            return db;
        };
        return db;
    } catch (error) {
        fence.close();
        throw error;
    }
}
