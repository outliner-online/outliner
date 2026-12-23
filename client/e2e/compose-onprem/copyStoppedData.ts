import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Run on the Linux host after Compose down. Verify owner-only storage on
// both sides without changing the source, filtering files or taking locks.
export function copyStoppedData(source: string, destination: string) {
    function checkStorage(dir: string) {
        for (const name of ["projects.sqlite", "database.sqlite", "database.sqlite.maintenance"]) {
            const file = path.join(dir, name);
            const stat = fs.lstatSync(file);
            assert.ok(stat.isFile(), file);
            assert.equal(stat.uid, process.getuid!(), file);
            assert.equal(stat.gid, process.getgid!(), file);
            if (name !== "projects.sqlite") assert.equal(stat.mode & 0o777, 0o600, file);
        }
    }
    checkStorage(source);
    fs.cpSync(source, destination, { recursive: true, force: false, errorOnExist: true });
    checkStorage(destination);
    assert.deepEqual(fs.readdirSync(destination, { recursive: true }).sort(),
        fs.readdirSync(source, { recursive: true }).sort());
}
