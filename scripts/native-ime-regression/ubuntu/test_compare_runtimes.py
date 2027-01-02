"""Comparison CLI gates on both native runs, using the verdict suite's evidence fixtures."""
import json
import os
from pathlib import Path
import shutil
import sys
import subprocess
import tempfile
import unittest

import test_report
from test_panel import frame
from test_verdict import sample as placement_sample
from verdict import placement_verdict

SHA, TREE = "a" * 40, "b" * 40
IMAGE = "ghcr.io/outliner-online/outliner@sha256:" + "c" * 64
RUN = "123-1"
POINTER = "sha256:" + "e" * 64


def write(directory, path, value):
    target = directory / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(value))


class Comparison(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.direct, self.image = (self.root / f"native-ime-ubuntu-{mode}-{RUN}/job_logs/native-ime-regression/ubuntu"
                                   for mode in ("direct", "preview"))
        fixture = test_report.NativeSelectionReport()
        files = [dict(path=f"client/src/{i}.ts", status=200, matches=True, committedSha256="d" * 64,
                      servedSha256="d" * 64) for i in range(8)]
        served = dict(verified=True, sha=SHA, tree=TREE, trackedModifications="", files=files)
        write(self.direct, "application-identity.json", served)
        result = fixture.result(test_report.PLACEMENT + test_report.SELECTION)
        result.update(application=served, harness=dict(sha=SHA), tolerances=dict(horizontal_px=2, vertical_px=2),
                      scenario_errors=[])
        for scenario in result["scenarios"]:
            for sample in scenario["samples"]:
                for surface in ("application", "reference"):
                    sample[surface].update(placement_sample())
                sample["screen_height"] = 1600
                sample["verdict"] = placement_verdict(sample["application"], sample["reference"], sample["screen_height"])
        write(self.direct, "results.json", result)
        write(self.direct, "commands.json", [dict(args=["xdotool", "key", "--clearmodifiers", "Down"])])
        write(self.direct, "verdict.json", dict(ok=True))
        for browser in ("firefox", "chrome"):
            write(self.direct, f"{browser}/prediction.json", dict(fixture.prediction(browser), sha=SHA, tree=TREE))
            commands = [dict(args=["git", "-C", ".", "rev-parse", ref], output=revision)
                        for ref, revision in (("HEAD", SHA), ("HEAD^{tree}", TREE))] + [{}]
            commands += [dict(args=["xdotool", "type", "--clearmodifiers", "--delay", "60", char]) for char in "iaa"*3]
            write(self.direct, f"{browser}/commands.json", commands)
        _, _, raw = frame()
        from selection import selection
        before = selection(raw, 42, 0)
        native = selection(dict(raw, cursor=2, sequence=8, selected="二本"), 42, 0)
        sample = dict(compositions=1, panel=dict(viewable=True, owner_pid=42), before_selection=before,
                      selection=native, text=native["expected"])
        controls = [dict(name=name, rejected=True) for name in test_report.SELECTION]
        controls.extend(dict(name="control-" + reason, rejected=True, trace=dict(outcome=reason))
                        for reason in ("absent", "stale", "foreign", "ambiguous"))
        controls.append(dict(name="control-delayed", trace=dict(transitions=[dict(state=s) for s in ("absent", "observed")])))
        write(self.direct, "selection-preflight/selection-preflight.json",
              dict(ok=True, sha=SHA, assertions=[dict(passed=True)], controls=controls, samples=[sample]*3))
        for file, value in (("mode.txt", "direct"), ("run-identity.txt", RUN), ("checkout-sha.txt", SHA),
                            ("os-release.txt", 'ID=ubuntu\nVERSION_ID="24.04"')):
            (self.direct / file).write_text(value + "\n")
        shutil.copytree(self.direct, self.image)
        (self.image / "mode.txt").write_text("image\n")
        write(self.image, "runtime-resolution.json", dict(image=IMAGE, runtime="native-ime", bootstrap=False, pointerDigest=POINTER))

    def run_comparison(self, image_outcome="success"):
        proc = subprocess.run([sys.executable, str(Path(__file__).with_name("compare-runtimes.py")), str(self.root)],
                              env=dict(os.environ, GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="1",
                                       DIRECT_OUTCOME="success", IMAGE_OUTCOME=image_outcome, EXPECTED_HEAD=SHA,
                                       EXPECTED_IMAGE=IMAGE), capture_output=True, text=True)
        return proc, json.loads((self.root / "comparison.json").read_text())

    def test_both_lanes_pass_with_same_checkout_and_real_evidence(self):
        proc, report = self.run_comparison()
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIs(report["sameRevision"], True)
        self.assertEqual(report["pointerDigest"], POINTER)
        self.assertEqual(report["lanes"]["image"]["prediction"]["chrome"]["scenarios"]["edge"]["reference"]["mapped"], [150, 125])

    def test_chrome_cancel_boundary_applies_to_both_lanes(self):
        predictions = {}
        for name, directory, direction in (("direct", self.direct, -1), ("image", self.image, 1)):
            evidence = json.loads((directory / "chrome/prediction.json").read_text())
            predictions[name] = (directory, evidence, direction)

        for offset, exit_code in ((16, 0), (17, 1)):
            for directory, evidence, direction in predictions.values():
                case = evidence["scenarios"]["cancel"]
                for phase in ("afterRelease", "dwell"):
                    case["application"][phase][0] = case["reference"][phase][0] + direction * offset
                write(directory, "chrome/prediction.json", evidence)
            with self.subTest(offset=offset):
                proc, report = self.run_comparison()
                self.assertEqual(proc.returncode, exit_code, proc.stdout + proc.stderr)
                expected = ["prediction: Firefox or Chrome prediction failed"] if exit_code else []
                for name in predictions:
                    self.assertEqual(report["lanes"][name]["errors"], expected)

    def test_rejects_mismatched_runtime_digest(self):
        write(self.image, "runtime-resolution.json",
              dict(image=IMAGE[:-1] + "d", runtime="native-ime", bootstrap=False))
        proc, report = self.run_comparison()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("identity: Verified runtime digest mismatch", report["lanes"]["image"]["errors"])

    def test_replays_native_conversion_coordinates_and_retains_the_contradiction(self):
        path = self.image / "results.json"
        original = path.read_text()
        for surface, axis in (("application", "x"), ("reference", "y")):
            with self.subTest(surface=surface, axis=axis):
                data = json.loads(original)
                stage = data["scenarios"][0]["samples"][0]
                stage[surface]["panel"][axis] += 60
                write(self.image, "results.json", data)
                proc, report = self.run_comparison()
                self.assertEqual(proc.returncode, 1)
                lane = report["lanes"]["image"]
                self.assertIn("conversion: Conversion coordinates contradict the passing verdict: "
                              "empty-confirm-application stage 1", lane["errors"])
                stage = lane["conversion"]["empty-confirm-application"][0]
                self.assertTrue(stage["ok"])
                self.assertFalse(stage["replayed"]["ok"])
                self.assertIn(60, [abs(d) for d in stage["replayed"]["displacement"]])

    def test_preserves_failed_prediction_and_rejects_missing_or_mismatched_evidence(self):
        path = self.image / "chrome/prediction.json"
        result = json.loads(path.read_text())
        result["scenarios"]["edge"]["application"]["mapped"][0] += 60
        write(self.image, "chrome/prediction.json", result)
        proc, report = self.run_comparison("failure")
        self.assertEqual(proc.returncode, 1)
        lane = report["lanes"]["image"]
        self.assertIn("prediction: Firefox or Chrome prediction failed", lane["errors"])
        self.assertEqual(lane["prediction"]["chrome"]["scenarios"]["edge"]["application"]["mapped"], [210, 125])
        path.unlink()
        (self.image / "checkout-sha.txt").write_text("f" * 40)
        proc, report = self.run_comparison()
        self.assertEqual(proc.returncode, 1)
        self.assertFalse(report["sameRevision"])
        self.assertTrue(any(error.startswith("prediction:") for error in report["lanes"]["image"]["errors"]))
        self.assertIn("identity: checkout-sha.txt mismatch", report["lanes"]["image"]["errors"])


if __name__ == "__main__":
    unittest.main()
