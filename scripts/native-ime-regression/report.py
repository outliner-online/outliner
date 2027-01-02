"""Summarize one native IME regression job into verdict.json and a Markdown report.

Usage: python3 report.py ubuntu|windows <artifact directory>

The verdict is derived only from the job's own assertion records and evidence files; a
missing file is a failure, never a skipped check. Exit status is non-zero unless the
required native scenarios and controls all passed for a verified application revision.
"""
import json
import os
import sys
from pathlib import Path


def load(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def predictions(directory):
    sys.path.insert(0, str(Path(__file__).parent / "ubuntu"))
    from verdict import PREDICTION_HORIZONTAL_TOLERANCE_PX, prediction_checks, prediction_limits
    results = load(directory / "results.json") or {}
    identity = results.get("application") or {}
    rows = ["### First Mozc prediction (X11 screen pixels)", ""]
    ok = True
    for browser in ("firefox", "chrome"):
        result = load(directory / browser / "prediction.json") or {}
        try:
            rows.append(f"- {browser} {result['version']} {result['ime'].replace(chr(10), ' ')}")
            ok &= result["browser"] == browser and bool(result["version"] and result["ime"])
            limits = prediction_limits(result["calibration"])
            commands = load(directory / browser / "commands.json")
            ok &= (result["dpr"] == 1 and result["tolerance"] == limits
                   and result["sha"] == identity["sha"] == results["harness"]["sha"]
                   and result["tree"] == identity["tree"] and bool(result["tree"] and result["sha"]))
            rows.append(f"  - {result['sha']} tree {result['tree']} DPR 1 "
                        f"X tolerance {PREDICTION_HORIZONTAL_TOLERANCE_PX} px, Y tolerance {limits[1]} px "
                        f"(X/Y pointer calibration residual bounds {limits} px)")
            previous = result["revisionCommand"]
            ok &= type(previous) is int
            for ref, field in (("HEAD", "sha"), ("HEAD^{tree}", "tree")):
                entry = commands[previous]
                ok &= (previous >= 0 and entry["args"][0:2] == ["git", "-C"]
                       and entry["args"][3:] == ["rev-parse", ref] and entry["output"].strip() == result[field])
                previous += 1
            for label in ("mid", "edge", "cancel"):
                case = result["scenarios"][label]
                checks = prediction_checks(case, browser, limits)
                for key, char in (("priorPanel", "i"), ("application", "a"), ("reference", "a")):
                    index = case[key]["command"]
                    ok &= (type(index) is int and index > previous and commands[index]["args"]
                           == ["xdotool", "type", "--clearmodifiers", "--delay", "60", char])
                    previous = index
                if browser == "chrome" and label == "edge":
                    for phase in ("afterRelease", "dwell"):
                        for key in ("application", "reference"):
                            rows.append(f"  - {phase} {key} {case[key]['observations'][phase]['bounds']}")
                passed = (case["label"] == label and case["confirmed"] == (label != "cancel")
                          and checks == case["checks"] and all(checks.values()))
                ok &= passed
                caret = [(round(case[k]["left"]), round(case[k]["top"])) for k in ("prior", "current")]
                panels = [(case[k]["mapped"], case[k]["afterRelease"], case[k]["dwell"]) for k in ("application", "reference")]
                rows.append(f"  - {label} {case['application']['preedit']} prior/current {caret}, "
                            f"map/release/dwell (app, reference) {panels} {'PASS' if passed else 'FAIL'}")
            ok &= result["control"] == dict(checks, mapped=False)
        except (KeyError, IndexError, TypeError, ValueError, AttributeError, OverflowError):
            rows.append(f"- {browser} missing or invalid prediction evidence")
            ok = False
    return ok, rows


def firefox_conversion(directory):
    results = load(directory / "results.json") or {}
    identity = results.get("application") or {}
    assertions = results.get("assertions") or []
    failed = [a["name"] for a in assertions if not a["passed"]]
    rows = []
    for scenario in results.get("scenarios") or []:
        for index, sample in enumerate(scenario["samples"]):
            verdict = sample["verdict"]
            native = sample["application"].get("selection") or {}
            horizontal = verdict.get("displacement_px")
            vertical = verdict.get("vertical_displacement_px")
            covered = verdict.get("covered")
            measured = lambda value: "unavailable" if value is None else f"{value:.2f}"
            rows.append(f"| {scenario['label']} | {index + 1} | `{native.get('text')}` | `{native.get('segment')}` | "
                        f"{measured(horizontal)} | {measured(vertical)} | "
                        f"{measured(min(covered.values()) if covered else None)} | "
                        f"{'PASS' if verdict['ok'] else 'FAIL'} |")
    controls = [f"| {c['name']} | {', '.join(c.get('failed') or [r['control'] for r in c.get('rejections', [])])} | "
                f"{c.get('defect_px', '-') if 'defect_px' in c else '-'} |" for c in results.get("negative_controls") or []]
    scenarios = {s["label"] for s in results.get("scenarios") or []}
    required = {"empty-confirm-application", "empty-cancel-application", "after-text-confirm-application",
                "after-text-cancel-application", "right-edge-confirm-application", "right-edge-cancel-application"}
    wrapped = {scenario["label"] for scenario in results.get("scenarios", [])
               if scenario.get("wrapped", {}).get("verified") is True
               and len(scenario["wrapped"].get("line_counts", [])) == 3
               and scenario["wrapped"]["line_counts"][1] >= 2}
    wrapped_required = {"right-edge-confirm-application", "right-edge-cancel-application"}
    placements_complete = all(
        len(scenario.get("samples", [])) == 3 and all(
            sample.get("verdict", {}).get("ok") is True
            and sample["verdict"].get("displacement_px") is not None
            and sample["verdict"].get("vertical_displacement_px") is not None
            and sample["verdict"].get("anchor_index") is not None
            and all(sample.get(surface, {}).get("reading_visibility", {}).get("ok") is True
                    and sample[surface]["reading_visibility"].get("checked_glyphs", 0) > 0
                    for surface in ("application", "reference"))
            for sample in scenario["samples"])
        for scenario in results.get("scenarios", []))
    control_names = {c["name"] for c in results.get("negative_controls") or []}
    required_controls = {"control-missing-and-foreign", "control-horizontal-displacement-without-overlap",
                         "control-overlap-without-horizontal-displacement", "control-redraw-without-selection-change",
                         "control-native-selection-preedit-mismatch", "control-native-selection-commit-mismatch",
                         "control-vertical-displacement-without-overlap", "control-unreadable-native-glyph"}
    ok = (results.get("status") == "PASSED" and identity.get("verified") is True and bool(assertions) and not failed
          and required <= scenarios and required_controls <= control_names
          and wrapped_required <= wrapped and placements_complete)
    lines = ["## Ubuntu/X11 Firefox + Fcitx5 native IME regression", "",
             f"**Verdict: {'PASSED' if ok else 'FAILED'}**", "",
             f"- Application SHA (served, verified={identity.get('verified')}): `{identity.get('sha')}`",
             f"- Harness SHA: `{(results.get('harness') or {}).get('sha')}`",
             f"- Run: {(results.get('run') or {}).get('url')}",
             f"- Assertions: {len(assertions) - len(failed)} passed, {len(failed)} failed",
             f"- Tolerances (declared before observation): `{json.dumps(results.get('tolerances'))}`",
             f"- Calibration: `{json.dumps((results.get('calibration') or {}))[:300]}`", ""]
    if failed:
        lines += ["Failed assertions:", ""] + [f"- `{name}`" for name in failed[:40]] + [""]
    lines += ["| Scenario | Stage | Native selected candidate | Focused segment | Horizontal displacement px | Vertical displacement px | Anchor coverage px | Verdict |",
              "| --- | --- | --- | --- | --- | --- | --- | --- |"] + rows + ["",
              "| Negative control | Rejected by | Defect px |", "| --- | --- | --- |"] + controls
    versions = directory / "versions.txt"
    if versions.exists():
        lines += ["", "```", versions.read_text(errors="replace").strip(), "```"]
    return ok, dict(platform="ubuntu", ok=ok, failed=failed, application=identity), lines


def ubuntu(directory):
    # The Firefox conversion checkpoint runs before the two prediction profiles.
    conversion, verdict, lines = firefox_conversion(directory)
    observed, prediction_rows = predictions(directory)
    ok = conversion and observed
    verdict["ok"] = ok
    lines[2] = f"**Verdict: {'PASSED' if ok else 'FAILED'}**"
    return ok, verdict, lines + [""] + prediction_rows


WINDOWS_CONTROLS = {"production-1-confirm": 3, "production-1-cancel": 1, "production-2-confirm": 4,
                    "production-2-cancel": 1}


def standalone_verified(directory, results):
    # results is independently checked against the job, harness and served revision.
    expected = {key: results.get(key) for key in ("sha", "run", "attempt")}
    expected.update(sessionId=results.get("standaloneSessionId"), action="standalone")
    if not all(isinstance(value, str) and value.strip() for value in expected.values()):
        return False

    def current(record):
        return isinstance(record, dict) and all(record.get(k) == v for k, v in expected.items())

    evidence = load(directory / "second-correlation.json")
    if not current(evidence):
        return False
    order = [evidence.get(k) for k in ("anchorSequence", "candidateSequence", "finalSequence")]
    if (evidence.get("selected") is not True or type(evidence.get("generation")) is not int
            or evidence["generation"] < 2 or not all(type(n) is int for n in order)
            or not 0 < order[0] <= order[1] <= order[2]):
        return False
    absent = "Missing or ambiguous visible native candidate window"
    inactive = "No current composition; older composition events cannot satisfy a new session"
    reasons = {
        "direct-latin": absent, "missing-candidate": absent, "stale-candidate": absent,
        "direct-latin-after-japanese": absent, "captured-after-disappearance": inactive,
        "committed-unicode-only": inactive, "unchanged-selection": "Unchanged selection cannot count as navigation",
        "old-generation": "Candidate correlation: generation-mismatch",
    }
    for name in ("session-mismatch", "action-mismatch", "stale-observation", "before-anchor", "after-state"):
        reasons[name] = f"Candidate correlation: {name}"
    for name, reason in reasons.items():
        control = load(directory / f"control-{name}.json")
        if (not current(control) or control.get("control") != name or control.get("rejected") is not True
                or control.get("reason") != reason):
            return False
    return True


def current_windows_run(results, revision, identity):
    # A same-repository PR evaluates its head, while GITHUB_SHA can be the merge commit.
    sha = identity.get("sha")
    if not (identity.get("verified") is True and sha and sha == os.environ.get("NATIVE_IME_APPLICATION_SHA", sha)
            and revision.get("applicationSha") == revision.get("applicationImageLabel") == sha
            and revision.get("harnessSha") == results.get("sha") == sha):
        return False
    run = results.get("run")
    if os.environ.get("GITHUB_RUN_ID"):
        run = f"https://github.com/{os.environ.get('GITHUB_REPOSITORY')}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
    attempt = os.environ.get("GITHUB_RUN_ATTEMPT", results.get("attempt"))
    return (run == results.get("run") == revision.get("run")
            and attempt == results.get("attempt") == revision.get("attempt"))


def windows(directory):
    results = load(directory / "results.json") or {}
    capabilities = results.get("capabilities") or {}
    identity = load(directory / "application-identity.json") or {}
    revision = load(directory / "application-revision.json") or {}
    scenarios = load(directory / "production-scenarios.json") or []
    if isinstance(scenarios, dict):
        scenarios = [scenarios]
    proven = {key: value.get("status") for key, value in capabilities.items()}
    current = current_windows_run(results, revision, identity)
    sessions = results.get("completedSessions") or {}
    actions = {}
    for scenario in scenarios:
        baseline = scenario.get("baseline", {})
        action = baseline.get("action")
        if action not in WINDOWS_CONTROLS:
            continue
        selected = load(directory / f"{action}-selected.json") or {}
        native = selected.get("candidate", {})
        executed = (current and action not in actions and sessions.get(action) == baseline.get("sessionId")
                    and not scenario.get("skipped") and scenario.get("executed", True) is True
                    and not scenario.get("simulated") and not scenario.get("synthetic")
                    and scenario.get("cancel") is action.endswith("-cancel")
                    and selected.get("sessionId") and selected["sessionId"] == baseline.get("sessionId")
                    and selected.get("action") == action and selected.get("compositionId") == 1
                    and native.get("selected") is True and scenario.get("candidate")
                    and scenario["candidate"] == native.get("name")
                    and scenario.get("after", {}).get("action") == action
                    and scenario.get("after", {}).get("sessionId") == baseline.get("sessionId"))
        actions[action] = scenario.get("result") if executed else "FAILED"
    controls = {}
    for path in directory.glob("production-*-control-*.json"):
        control = load(path) or {}
        action = path.name.split("-control-")[0]
        observed = control.get("observed", {})
        controls.setdefault(action, []).append(control.get("rejected") is True and observed.get("action") == action
                                               and observed.get("sessionId") == sessions.get(action))
    for action, count in WINDOWS_CONTROLS.items():
        rejected = controls.get(action, [])
        if action in actions and (len(rejected) != count or not all(rejected)):
            actions[action] = "FAILED"
    ok = (current
          and standalone_verified(directory, results) and len(scenarios) == len(WINDOWS_CONTROLS)
          and set("ABCDEFGHIJK") <= set(proven) and all(v == "PROVEN" for v in proven.values())
          and all(actions.get(action) == "PROVEN" for action in WINDOWS_CONTROLS))
    lines = ["## Windows Firefox + Microsoft Japanese IME native regression", "",
             f"**Verdict: {'PASSED' if ok else 'FAILED'}**", "",
             f"- Application SHA (served, verified={identity.get('verified')}): `{identity.get('sha')}`; "
             f"backend image label `{revision.get('applicationImageLabel')}`",
             f"- Harness SHA: `{revision.get('harnessSha') or os.environ.get('GITHUB_SHA')}`",
             f"- Capabilities: `{json.dumps(proven)}`",
             "", "| Scenario | Outcome | Live document/cursor controls rejected |", "| --- | --- | --- |"]
    for action, count in WINDOWS_CONTROLS.items():
        rejected = controls.get(action, [])
        lines.append(f"| {action} | {actions.get(action, 'NOT RUN')} | {sum(rejected)}/{count} |")
    return ok, dict(platform="windows", ok=ok, capabilities=proven, scenarios=actions,
                    controls={k: sum(v) for k, v in controls.items()}, application=identity), lines


def main():
    platform, directory = sys.argv[1], Path(sys.argv[2])
    ok, verdict, lines = (ubuntu if platform == "ubuntu" else windows)(directory)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "verdict.json").write_text(json.dumps(verdict, ensure_ascii=False, indent=2), encoding="utf-8")
    report = "\n".join(lines) + "\n"
    (directory / "report.md").write_text(report, encoding="utf-8")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as stream:
            stream.write(report)
    print(report)
    raise SystemExit(0 if ok else 1)


if __name__ == "__main__":
    main()
