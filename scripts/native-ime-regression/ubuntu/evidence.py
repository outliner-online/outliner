"""Emit only measured, bounded fields after a successful native run."""
import json
import sys
from pathlib import Path

from selection import selection_changed

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from report import firefox_conversion  # noqa: E402


def require(condition):
    if not condition:
        raise ValueError("Incomplete or inconsistent native evidence")


def reference(result, sha):
    require(result["ok"] is True and result["sha"] == sha and result["assertions"]
            and all(a["passed"] is True for a in result["assertions"]))
    controls = {c["name"]: c for c in result["controls"]}
    for reason in ("absent", "stale", "foreign", "ambiguous"):
        control = controls["control-" + reason]
        require(control["rejected"] is True and control["trace"]["outcome"] == reason)
    for name in ("redraw-without-selection-change", "native-selection-preedit-mismatch",
                 "native-selection-commit-mismatch", "unreadable-native-glyph"):
        require(controls["control-" + name]["rejected"] is True)
    delayed = controls["control-delayed"]["trace"]
    require([step["state"] for step in delayed["transitions"]] == ["absent", "observed"])
    samples = result["samples"]
    require(len(samples) == 3)
    changed = 0
    for sample in samples:
        before, native = sample["before_selection"], sample["selection"]
        require(sample["compositions"] == samples[0]["compositions"] > 0
                and sample["panel"]["viewable"] is True
                and sample["panel"]["owner_pid"] == native["pid"] == before["pid"]
                and before["source"] == native["source"] == "fcitx5-candidate-list"
                and native["text"] and native["expected"] == sample["text"]
                and selection_changed(before, native))
        changed += 1
    return f"composition=active selected={len(samples[-1]['selection']['text'])} changed={changed} controls=passed"


def application(directory, sha):
    result = json.loads((directory / "results.json").read_text())
    require(result["harness"]["sha"] == result["application"]["sha"] == sha
            and not result["scenario_errors"] and firefox_conversion(directory)[0])
    return f"browser=firefox engine=fcitx5-mozc scenarios={len(result['scenarios'])} controls=passed"


if __name__ == "__main__":
    scenario, head, root = sys.argv[1:]
    if scenario == "fcitx5-mozc-reference":
        path = Path(root) / "selection-preflight/selection-preflight.json"
        print(reference(json.loads(path.read_text()), head))
    elif scenario == "firefox-native":
        print(application(Path(root), head))
    else:
        raise ValueError("Unknown native scenario")
