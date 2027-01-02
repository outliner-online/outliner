"""Compare both lanes of one workflow attempt without weakening either native verdict."""
import json
import math
import os
from pathlib import Path
import re
import sys

from evidence import reference
from report import firefox_conversion, predictions
from verdict import placement_verdict


def load(path):
    return json.loads(path.read_text())


def check(value, reason):
    if not value:
        raise ValueError(reason)


def identity(directory, mode, sha, image, run):
    for filename, expected in (("mode.txt", mode), ("run-identity.txt", run), ("checkout-sha.txt", sha)):
        check((directory / filename).read_text().strip() == expected, f"{filename} mismatch")
    lane_identity = {}
    if mode == "image":
        resolution = load(directory / "runtime-resolution.json")
        check(re.fullmatch(r"ghcr\.io/outliner-online/outliner@sha256:[a-f0-9]{64}", image)
              and resolution["image"] == image and resolution["runtime"] == "native-ime"
              and resolution["bootstrap"] is False
              and re.fullmatch(r"sha256:[a-f0-9]{64}", resolution["pointerDigest"]), "Verified runtime digest mismatch")
        lane_identity["pointerDigest"] = resolution["pointerDigest"]
    os_release = (directory / "os-release.txt").read_text().splitlines()
    check('VERSION_ID="24.04"' in os_release and "ID=ubuntu" in os_release, "Ubuntu 24.04 evidence required")
    served = load(directory / "application-identity.json")
    files = served["files"]
    check(served["verified"] is True and served["sha"] == sha and served["trackedModifications"] == ""
          and re.fullmatch("[a-f0-9]{40}", served["tree"])
          and len({entry["path"] for entry in files}) == len(files) == 8
          and all(entry["status"] == 200 and entry["matches"] is True
                  and re.fullmatch("[a-f0-9]{64}", entry["servedSha256"])
                  and entry["servedSha256"] == entry["committedSha256"] for entry in files),
          "Incomplete served revision identity")
    return dict(lane_identity, served=served)


def pixels(values):
    check(len(values) == 2 and all(type(value) in (int, float) and math.isfinite(value) for value in values),
          "Missing candidate coordinates")
    return values


def conversion(directory, lane, sha):
    result = load(directory / "results.json")
    check(result["application"] == lane["served"] and result["harness"]["sha"] == sha, "Conversion revision mismatch")
    placements = lane["conversion"] = {}
    lane["conversionTolerances"] = result["tolerances"]
    replay_failures = []
    for scenario in result["scenarios"]:
        stages = placements[scenario["label"]] = []
        for sample in scenario["samples"]:
            entry = {surface: pixels([sample[surface]["panel"]["x"], sample[surface]["panel"]["y"]])
                     for surface in ("application", "reference")}
            verdict = sample["verdict"]
            entry.update(displacement=pixels([verdict["displacement_px"], verdict["vertical_displacement_px"]]),
                         ok=verdict["ok"])
            stages.append(entry)
            height = sample["screen_height"]
            check(type(height) is int and height > 0, "Missing X11 screen height")
            replay = placement_verdict(sample["application"], sample["reference"], height)
            entry["replayed"] = dict(ok=replay["ok"], displacement=[replay["displacement_px"], replay["vertical_displacement_px"]])
            if not replay["ok"] or replay != verdict:
                replay_failures.append(f"{scenario['label']} stage {len(stages)}")
    check(not replay_failures, "Conversion coordinates contradict the passing verdict: " + ", ".join(replay_failures))
    commands = load(directory / "commands.json")
    check(any(entry["args"] == ["xdotool", "key", "--clearmodifiers", "Down"] for entry in commands),
          "Missing native candidate navigation")
    check(not result["scenario_errors"] and firefox_conversion(directory)[0], "Firefox conversion failed")


def prediction(directory, lane):
    observed = lane["prediction"] = {}
    for browser in ("firefox", "chrome"):
        evidence = load(directory / browser / "prediction.json")
        cases = observed[browser] = dict(version=evidence["version"], tolerance=evidence["tolerance"], scenarios={})
        for label, case in evidence["scenarios"].items():
            cases["scenarios"][label] = dict(
                checks=case["checks"],
                **{surface: {phase: pixels(case[surface][phase]) for phase in ("mapped", "afterRelease", "dwell")}
                   for surface in ("priorPanel", "application", "reference")})
    check(predictions(directory)[0], "Firefox or Chrome prediction failed")


def collect(directory, mode, sha, image, run, outcome):
    lane = dict(mode=mode, outcome=outcome, errors=[])
    checks = {
        "identity": lambda: lane.update(identity(directory, mode, sha, image, run)),
        "selection": lambda: reference(load(directory / "selection-preflight/selection-preflight.json"), sha),
        "conversion": lambda: conversion(directory, lane, sha),
        "prediction": lambda: prediction(directory, lane),
        "verdict": lambda: check(load(directory / "verdict.json")["ok"] is True and outcome == "success",
                                 "Native lane did not pass"),
    }
    for label, verify in checks.items():
        try:
            verify()
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError) as error:
            lane["errors"].append(f"{label}: {error}")
    return lane


def compare(root, sha, image, run, outcomes):
    report = dict(ok=False, sha=sha, image=image, run=run, lanes={})
    for mode, outcome in outcomes.items():
        artifact_lane = "preview" if mode == "image" else mode
        directory = root / f"native-ime-ubuntu-{artifact_lane}-{run}/job_logs/native-ime-regression/ubuntu"
        report["lanes"][mode] = collect(directory, mode, sha, image, run, outcome)
    direct, prebuilt = (report["lanes"][mode] for mode in ("direct", "image"))
    report["pointerDigest"] = prebuilt.get("pointerDigest")
    left, right = direct.get("served", {}), prebuilt.get("served", {})
    report["sameRevision"] = bool(left and right and left["tree"] == right["tree"] and left["files"] == right["files"])
    report["sameConversionTolerances"] = bool(direct.get("conversionTolerances")
                                               and direct["conversionTolerances"] == prebuilt.get("conversionTolerances"))
    report["ok"] = (report["sameRevision"] and report["sameConversionTolerances"]
                    and not direct["errors"] and not prebuilt["errors"])
    return report


if __name__ == "__main__":
    root = Path(sys.argv[1])
    run = f"{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    report = compare(root, os.environ["EXPECTED_HEAD"], os.environ["EXPECTED_IMAGE"], run,
                     dict(direct=os.environ["DIRECT_OUTCOME"], image=os.environ["IMAGE_OUTCOME"]))
    root.mkdir(parents=True, exist_ok=True)
    (root / "comparison.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    print(json.dumps({mode: lane["errors"] for mode, lane in report["lanes"].items()}, ensure_ascii=False))
    print(f"Same served revision: {report['sameRevision']}, same conversion tolerances: {report['sameConversionTolerances']}")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as stream:
            print(f"Native IME runtime comparison {'PASSED' if report['ok'] else 'FAILED'} for `{report['sha']}`"
                  f" using `{report['image']}`. See comparison.json for both lanes.", file=stream)
    raise SystemExit(0 if report["ok"] else 1)
