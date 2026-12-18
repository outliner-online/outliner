"""The Windows report CLI must preserve a failed verdict when setup leaves no output directory."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

REPORT = Path(__file__).resolve().parents[1] / "report.py"
ACTIONS = ("production-1-confirm", "production-1-cancel",
           "production-2-confirm", "production-2-cancel")
CONTROL_COUNTS = {"production-1-confirm": 3, "production-1-cancel": 1,
                  "production-2-confirm": 4, "production-2-cancel": 1}

SHA = "a" * 40
RUN = "https://github.com/example/outliner/actions/runs/42"


def complete_windows_evidence(directory):
    def save(name, data):
        (directory / f"{name}.json").write_text(json.dumps(data), encoding="utf-8")

    # Replay the producer's scenario, UIA selection and mutation records only in this temporary fixture.
    archive = REPORT.parents[2] / "docs/poc/assets/windows-native-ime-evidence.zip"
    prefix = "runs/37802796925/windows-native-ime/"
    with zipfile.ZipFile(archive) as evidence:
        scenarios = json.loads(evidence.read(prefix + "production-scenarios.json"))
        save("production-scenarios", scenarios)
        for path in evidence.namelist():
            if path.startswith(prefix + "production-") and (path.endswith("-selected.json") or "-control-" in path):
                (directory / Path(path).name).write_bytes(evidence.read(path))

    sessions = {s["baseline"]["action"]: s["baseline"]["sessionId"] for s in scenarios}
    save("application-identity", dict(verified=True, sha=SHA))
    save("application-revision", dict(applicationSha=SHA, applicationImageLabel=SHA, harnessSha=SHA,
                                      run=RUN, attempt="2"))
    identity = dict(sha=SHA, run=RUN, attempt="2", sessionId="c64caf16-20d3-4f04-922b-ae477f297322",
                    action="standalone")
    save("results", dict(standaloneSessionId=identity["sessionId"], sha=SHA, run=RUN, attempt="2", completedSessions=sessions,
                         capabilities={key: {"status": "PROVEN"} for key in "ABCDEFGHIJK"}))
    save("second-correlation", dict(identity, generation=3, anchorSequence=176, candidateSequence=177,
                                    finalSequence=177, selected=True))

    def rejection(name, reason):
        save("control-" + name, dict(identity, control=name, rejected=True, reason=reason))

    for name in ("direct-latin", "missing-candidate", "stale-candidate", "direct-latin-after-japanese"):
        rejection(name, "Missing or ambiguous visible native candidate window")
    for name in ("captured-after-disappearance", "committed-unicode-only"):
        rejection(name, "No current composition; older composition events cannot satisfy a new session")
    rejection("unchanged-selection", "Unchanged selection cannot count as navigation")
    rejection("old-generation", "Candidate correlation: generation-mismatch")
    for name in ("session-mismatch", "action-mismatch", "stale-observation", "before-anchor", "after-state"):
        rejection(name, "Candidate correlation: " + name)


def run_cli(directory, summary_path, attempt="2"):
    # Keep the fixture independent of the enclosing Ubuntu job's identity and summary.
    environment = dict(os.environ, GITHUB_STEP_SUMMARY=str(summary_path), GITHUB_REPOSITORY="example/outliner",
                       GITHUB_RUN_ID="42", GITHUB_RUN_ATTEMPT=attempt, NATIVE_IME_APPLICATION_SHA=SHA)
    return subprocess.run([sys.executable, str(REPORT), "windows", str(directory)],
                          capture_output=True, text=True, env=environment)


class WindowsReportCliOutputDirectory(unittest.TestCase):
    def test_absent_nested_directory_still_reports_failure(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "nested" / "artifacts" / "windows-native-ime"
            summary = Path(temporary) / "summary.md"
            summary.write_text("")
            self.assertFalse(directory.exists())
            completed = run_cli(directory, summary)
            self.assertNotEqual(completed.returncode, 0)
            self.assertNotIn("FileNotFoundError", completed.stderr)
            self.assertNotIn("No such file or directory", completed.stderr)
            verdict = json.loads((directory / "verdict.json").read_text(encoding="utf-8"))
            self.assertFalse(verdict["ok"])
            self.assertEqual(verdict["platform"], "windows")
            report = (directory / "report.md").read_text(encoding="utf-8")
            self.assertIn("FAILED", report)
            self.assertEqual(verdict.get("scenarios"), {})
            self.assertEqual(verdict.get("capabilities"), {})
            self.assertEqual(verdict.get("controls"), {})
            self.assertNotIn("| PROVEN |", report)
            for action, count in CONTROL_COUNTS.items():
                self.assertIn(f"| {action} | NOT RUN | 0/{count} |", report)
            summary_text = summary.read_text(encoding="utf-8")
            self.assertIn("FAILED", summary_text)
            self.assertNotIn("| PROVEN |", summary_text)
            for action, count in CONTROL_COUNTS.items():
                self.assertIn(f"| {action} | NOT RUN | 0/{count} |", summary_text)

    def test_existing_directory_with_partial_evidence_stays_failed_and_untouched(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "artifacts" / "windows-native-ime"
            directory.mkdir(parents=True)
            sentinel = directory / "probe-sentinel.txt"
            sentinel.write_text("untouched")
            (directory / "results.json").write_text(json.dumps({"capabilities": {}}))
            summary = Path(temporary) / "summary.md"
            summary.write_text("")
            completed = run_cli(directory, summary)
            self.assertNotEqual(completed.returncode, 0)
            verdict = json.loads((directory / "verdict.json").read_text(encoding="utf-8"))
            self.assertFalse(verdict["ok"])
            self.assertEqual(sentinel.read_text(), "untouched")
            self.assertIn("FAILED", (directory / "report.md").read_text(encoding="utf-8"))

    def test_complete_evidence_still_passes(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "artifacts" / "windows-native-ime"
            directory.mkdir(parents=True)
            complete_windows_evidence(directory)
            summary = Path(temporary) / "summary.md"
            summary.write_text("")
            completed = run_cli(directory, summary)
            self.assertEqual(completed.returncode, 0, completed.stderr)
            verdict = json.loads((directory / "verdict.json").read_text(encoding="utf-8"))
            self.assertTrue(verdict["ok"])
            self.assertEqual(verdict["scenarios"], dict.fromkeys(ACTIONS, "PROVEN"))
            self.assertEqual(verdict["controls"], CONTROL_COUNTS)
            self.assertIn("PASSED", (directory / "report.md").read_text(encoding="utf-8"))

    def test_previous_attempt_cannot_supply_current_scenarios(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            complete_windows_evidence(directory)
            completed = run_cli(directory, directory / "summary.md", attempt="3")
            self.assertEqual(completed.returncode, 1)
            verdict = json.loads((directory / "verdict.json").read_text(encoding="utf-8"))
            self.assertFalse(verdict["ok"])
            self.assertEqual(verdict["scenarios"], dict.fromkeys(ACTIONS, "FAILED"))

    def test_zero_scenarios_cannot_report_success(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "artifacts" / "windows-native-ime"
            directory.mkdir(parents=True)
            complete_windows_evidence(directory)
            (directory / "production-scenarios.json").write_text("[]")
            summary = Path(temporary) / "summary.md"
            summary.write_text("")
            completed = run_cli(directory, summary)
            self.assertNotEqual(completed.returncode, 0)
            verdict = json.loads((directory / "verdict.json").read_text(encoding="utf-8"))
            self.assertFalse(verdict["ok"])


if __name__ == "__main__":
    unittest.main()
