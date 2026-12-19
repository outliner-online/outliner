"""Join Classic UI visibility and the daemon's selection at one input transition."""
import sys
import time
from pathlib import Path

from selection import matches_preedit, selection, selection_changed

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "poc/native-ime"))
from observer import candidate_windows  # noqa: E402


class PanelFailure(AssertionError):
    pass


def native_candidates(windows, fcitx_pid):
    return [w for w in candidate_windows(windows, fcitx_pid) if w.get("owner_pid") == fcitx_pid]


def require_native_candidate(windows, fcitx_pid, composing, focused):
    if not composing or not focused:
        raise PanelFailure("inactive")
    # Count lookalikes before filtering by PID. A spoof alongside a real
    # panel cannot make the observation unique by failing the owner test.
    visible = [w for w in windows if candidate_windows([w], w.get("pid"))]
    if not visible:
        raise PanelFailure("absent")
    if len(visible) != 1:
        raise PanelFailure("ambiguous")
    if not native_candidates(visible, fcitx_pid):
        raise PanelFailure("foreign")
    return visible[0]


def validate_context(raw, pid, context):
    if (raw.get("source") != "fcitx5-candidate-list" or raw.get("pid") != pid
            or not context or raw.get("context") != context):
        raise PanelFailure("foreign-context")
    if not raw.get("focused"):
        raise PanelFailure("unfocused")


def observe(read, pid, composition, baseline, trace, previous=None, timeout=15):
    """One deadline. Never retry a contradictory identity, even if it disappears."""
    start = time.monotonic()
    deadline = start + timeout
    trace.update(outcome="unobserved", attempts=0, transitions=[], composition=composition,
                 baseline=baseline["sequence"], selected=0)
    while time.monotonic() < deadline:
        windows, current, raw = read()
        trace["attempts"] += 1
        named = [w for w in windows if w.get("name") == "Fcitx5 Input Window"]
        trace.update(named=len(named), mapped=sum(w.get("viewable") is True for w in named),
                     owned=sum(w.get("owner_pid") == pid for w in named),
                     focused=current.get("focused") is True, composing=current.get("composing") is True,
                     context_matches=raw.get("context") == baseline["context"])
        panel = native = None
        try:
            if not composition or current["compositions"] != composition:
                raise PanelFailure("stale-composition")
            panel = require_native_candidate(windows, pid, current["composing"], current["focused"])
            if previous and panel["id"] != previous["panel"]["id"]:
                raise PanelFailure("foreign-panel")
            if not raw:
                raise PanelFailure("missing-selection")
            validate_context(raw, pid, baseline["context"])
            if raw.get("sequence", 0) <= baseline["sequence"]:
                raise PanelFailure("stale")
            try:
                native = selection(raw, pid, baseline["sequence"])
            except (AssertionError, KeyError, TypeError):
                raise PanelFailure("invalid-selection") from None
            if previous and not selection_changed(previous["native"], native):
                raise PanelFailure("unchanged")
            if not matches_preedit(native, current["preedit"]):
                raise PanelFailure("preedit-mismatch")
            outcome = "observed"
        except PanelFailure as error:
            outcome = str(error)

        now = time.monotonic()
        elapsed = round((now - start) * 1000)
        if outcome != trace["outcome"] and len(trace["transitions"]) < 16:
            trace["transitions"].append(dict(ms=elapsed, state=outcome))
        trace.update(outcome=outcome, elapsed_ms=elapsed, panel_id=panel and panel["id"],
                     sequence=raw.get("sequence"), selected=len(native["text"]) if native else 0)
        if outcome == "observed":
            if now >= deadline:
                trace["outcome"] = "late"
                raise PanelFailure("late")
            return dict(panel=panel, native=native, windows=windows, state=current, raw=raw)
        if outcome not in ("absent", "missing-selection", "stale", "invalid-selection",
                           "unchanged", "preedit-mismatch"):
            raise PanelFailure(outcome)
        time.sleep(max(0, min(.1, deadline - now)))
    trace.update(timed_out=True, elapsed_ms=round((time.monotonic() - start) * 1000))
    raise PanelFailure(trace["outcome"])
