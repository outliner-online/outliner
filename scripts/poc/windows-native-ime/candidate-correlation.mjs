import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const positive = n => Number.isSafeInteger(n) && n > 0;

// Only fixed reason codes cross the process boundary. Native ownership, visibility,
// selection and foreground checks remain in the Windows observer.
export function correlate({ candidate: c, state, anchor, starts, ageMs }) {
    const observations = anchor ? [c, anchor] : [c];
    for (const key of ["sessionId", "action"]) {
        if (typeof state[key] !== "string" || !state[key].trim() || observations.some(o => o[key] !== state[key])) {
            return key === "sessionId" ? "session-mismatch" : "action-mismatch";
        }
    }
    if (!positive(state.compositionId) || observations.some(o => o.compositionId !== state.compositionId)) {
        return "generation-mismatch";
    }
    if (state.composing !== true || c.composingBefore !== true || (anchor && anchor.composing !== true)) {
        return "inactive-composition";
    }
    if (!positive(c.observationSequence) || !positive(state.sequence) || (anchor && !positive(anchor.sequence))) {
        return "invalid-sequence";
    }
    if (anchor && c.observationSequence < anchor.sequence) return "before-anchor";
    if (c.observationSequence > state.sequence) return "after-state";
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 15000) return "stale-observation";
    const current = starts.filter(e =>
        e.type === "compositionstart" && e.trusted === true && e.sessionId === state.sessionId
        && e.action === state.action && e.compositionId === state.compositionId
    );
    if (current.length !== 1) return "missing-or-ambiguous-start";
    // Product telemetry numbers snapshots. The standalone fixture numbers events.
    if (state.action === "standalone") {
        const start = current[0].sequence;
        if (!positive(start) || start > (anchor?.sequence ?? c.observationSequence)) return "before-start";
    }
    return "matched";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        console.log(correlate(JSON.parse(readFileSync(0, "utf8"))));
    } catch {
        process.exitCode = 1;
    }
}
