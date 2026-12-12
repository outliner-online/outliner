const fs = require("node:fs");

const phases = [
    "suite-entry",
    "intentional-config-fixtures",
    "compose-build",
    "compose-startup",
    "runtime-checks",
    "browser-runner",
    "test-begin",
    "post-browser-audit",
    "complete",
];

function mark(phase) {
    const path = process.env.COMPOSE_CI_PROGRESS;
    if (!path) return;
    if (fs.existsSync(path) && fs.statSync(path).size > 1024) throw new Error("Oversized Compose CI progress");
    const events = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : [];
    if (!Array.isArray(events) || JSON.stringify(events) !== JSON.stringify(phases.slice(0, events.length))) {
        throw new Error("Invalid Compose CI progress");
    }
    if (phase === "test-begin" && events.at(-1) === phase) return;
    if (phase !== phases[events.length]) throw new Error("Invalid Compose CI phase transition");
    fs.writeFileSync(`${path}.tmp`, JSON.stringify([...events, phase]));
    fs.renameSync(`${path}.tmp`, path);
}

module.exports = { mark, phases };
if (require.main === module) mark(process.argv[2]);
