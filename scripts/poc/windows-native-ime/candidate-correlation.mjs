import { readFileSync } from "node:fs";

const positive = n => Number.isSafeInteger(n) && n > 0;

// Only fixed reason codes cross the process boundary. Native ownership, visibility,
// selection and foreground checks remain in the Windows observer.
function correlate({ candidate: c, state, anchor, starts, ageMs }) {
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

// CLI only. Exactly one UTF-8 JSON request on stdin and one ASCII reason on stdout.
// A semantic rejection is a successful invocation. Never echo input or exceptions.
let failure = 1; // stdin read
try {
    const bytes = readFileSync(0);
    failure = 2; // invalid UTF-8, JSON or request shape
    const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const evidence = JSON.parse(input);
    if (!evidence?.candidate || !evidence.state || !Array.isArray(evidence.starts)) {
        throw new TypeError();
    }
    failure = 3; // helper execution
    process.stdout.write(correlate(evidence));
} catch {
    process.exitCode = failure;
}
