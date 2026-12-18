"""Replay archived native observations without producing any live capability evidence."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from report import windows, WINDOWS_CONTROLS
from ubuntu.test_report_cli import complete_windows_evidence

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "scripts/poc/windows-native-ime/candidate-correlation.mjs"


def recorded(name):
    with zipfile.ZipFile(ROOT / "docs/poc/assets/windows-native-ime-evidence.zip") as archive:
        data = archive.read(f"runs/37802796925/windows-native-ime/{name}.json")
        return json.loads(data.decode("utf-8-sig"))


class Candidate(unittest.TestCase):
    def test_cli_rejects_invalid_requests_without_echo(self):
        for payload in (b'{"PRIVATE_SENTINEL":', b'{}', b'\xff'):
            result = subprocess.run(["node", str(CLI)], input=payload, capture_output=True, timeout=10)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (2, b"", b""))

    def test_observer(self):
        candidate, = recorded("candidate-second-generation")
        events = recorded("browser-events")["events"]
        latin = recorded("control-direct-latin-state")
        sequence = candidate["observationSequence"]

        def at(n):
            event = next(e for e in events if e["sequence"] == n)
            return dict(event, composing=event["isComposing"])

        state, anchor = at(sequence), at(sequence - 1)
        starts = [e for e in events if e["type"] == "compositionstart" and e["sequence"] <= sequence]
        self.assertFalse(latin["composing"])
        self.assertEqual(state["compositionId"], latin["compositionId"] + 1)
        self.assertEqual(sum(item["selected"] is True for item in candidate["children"]), 1)
        evidence = dict(candidate=candidate, state=state, anchor=anchor, starts=starts, ageMs=0)

        def check(reason, **changes):
            result = subprocess.run(["node", str(CLI)], input=json.dumps({**evidence, **changes}),
                                    capture_output=True, text=True, check=True, timeout=10)
            self.assertEqual(result.stdout, reason)
            self.assertEqual(result.stderr, "")

        check("matched")
        check("after-state", state=anchor)
        check("generation-mismatch", candidate=recorded("candidate-open")[0])
        check("session-mismatch", candidate=dict(candidate, sessionId="PRIVATE_SENTINEL"))
        check("action-mismatch", candidate=dict(candidate, action="PRIVATE_SENTINEL"))
        check("before-anchor", candidate=dict(candidate, observationSequence=sequence - 2))
        check("after-state", candidate=dict(candidate, observationSequence=sequence + 1))
        check("invalid-sequence", candidate=dict(candidate, observationSequence=None))
        check("inactive-composition", candidate=dict(candidate, composingBefore=False))
        check("stale-observation", ageMs=15000)
        check("stale-observation", ageMs=-1)
        check("before-start", anchor=dict(anchor, sequence=starts[-1]["sequence"] - 1))
        for change in [dict(trusted=False), dict(action="foreign"), dict(sessionId="foreign")]:
            check("missing-or-ambiguous-start", starts=[{**starts[-1], **change}])

    def test_product_snapshot_order(self):
        action = "production-2-confirm"
        anchor = recorded(action + "-preedit")
        candidate = recorded("candidate-" + action + "-open")[0]
        navigation = recorded("candidate-" + action + "-navigation")[0]
        state = dict(anchor, sequence=navigation["observationSequence"])
        evidence = dict(candidate=candidate, state=state, anchor=anchor, starts=anchor["events"], ageMs=0)
        result = subprocess.run(["node", str(CLI)], input=json.dumps(evidence),
                                capture_output=True, text=True, check=True, timeout=10)
        self.assertEqual(result.stdout.strip(), "matched")

    @patch.dict(os.environ, GITHUB_REPOSITORY="example/outliner", GITHUB_RUN_ID="42", GITHUB_RUN_ATTEMPT="2",
                NATIVE_IME_APPLICATION_SHA="a" * 40, GITHUB_SHA="b" * 40)
    def test_attempt_two_requires_current_complete_evidence(self):
        scenarios = recorded("production-scenarios")
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)

            def save(name, data):
                (directory / f"{name}.json").write_text(json.dumps(data), encoding="utf8")

            save("production-scenarios", scenarios)
            self.assertFalse(windows(directory)[0])  # Archived scenarios alone prove nothing.
            complete_windows_evidence(directory)
            results = json.loads((directory / "results.json").read_text())
            sessions = results["completedSessions"]
            revision = json.loads((directory / "application-revision.json").read_text())
            run = revision["run"]
            ok, report, _ = windows(directory)
            self.assertTrue(ok)
            self.assertEqual(report["scenarios"], dict.fromkeys(WINDOWS_CONTROLS, "PROVEN"))
            # Hold the independently current job, application and product records fixed.
            correlation = "second-correlation"
            controls = [path.stem for path in directory.glob("control-*.json")]
            self.assertEqual(len(controls), 13)
            standalone = {name: json.loads((directory / f"{name}.json").read_text())
                          for name in [correlation, *controls]}

            def reject(names, **changes):
                for name in names:
                    save(name, {**standalone[name], **changes})
                self.assertFalse(windows(directory)[0], (names, changes))
                for name in names:
                    save(name, standalone[name])

            for changes in [dict(attempt="1"), dict(run=run + "0"), dict(sha="b" * 40),
                            dict(sessionId="foreign"), dict(action="other")]:
                reject(standalone, **changes)
                reject([correlation], **changes)
                reject(["control-old-generation"], **changes)
            for name in controls:
                reject([name], reason="Candidate correlation: wrong-reason")
            reject(["control-old-generation"], reason="Candidate correlation: session-mismatch")
            reject(["control-old-generation"], rejected=False)
            reject(["control-missing-candidate"], control="direct-latin")
            reject([correlation], candidateSequence=178)
            (directory / "control-old-generation.json").unlink()
            self.assertFalse(windows(directory)[0])
            save("control-old-generation", standalone["control-old-generation"])
            self.assertTrue(windows(directory)[0])
            action = scenarios[0]["baseline"]["action"]
            for env in [dict(GITHUB_RUN_ATTEMPT="3"), dict(GITHUB_RUN_ID="43"),
                        dict(NATIVE_IME_APPLICATION_SHA="b" * 40)]:
                with patch.dict(os.environ, **env):
                    self.assertFalse(windows(directory)[0])
            name = action + "-control-incorrect-caret"
            control = recorded(name)
            save(name, {**control, "observed": {**control["observed"], "sessionId": "old"}})
            self.assertEqual(windows(directory)[1]["scenarios"][action], "FAILED")
            save(name, control)
            for changes in [dict(attempt="1"), dict(run=run + "0"), dict(harnessSha="b" * 40)]:
                save("application-revision", {**revision, **changes})
                self.assertFalse(windows(directory)[0])
            save("application-revision", revision)
            for changes in [dict(attempt="1"), dict(completedSessions={**sessions, action: "stale"})]:
                save("results", {**results, **changes})
                self.assertEqual(windows(directory)[1]["scenarios"][action], "FAILED")
            save("results", results)
            for changes in [dict(skipped=True), dict(executed=False), dict(simulated=True), dict(result="SKIPPED")]:
                save("production-scenarios", [{**scenarios[0], **changes}, *scenarios[1:]])
                self.assertFalse(windows(directory)[0])
            save("production-scenarios", scenarios[1:])
            self.assertNotIn(action, windows(directory)[1]["scenarios"])
            save("production-scenarios", scenarios + scenarios[:1])
            self.assertEqual(windows(directory)[1]["scenarios"][action], "FAILED")
            save("production-scenarios", scenarios)
            save(action + "-selected", {})
            self.assertEqual(windows(directory)[1]["scenarios"][action], "FAILED")


if __name__ == "__main__":
    unittest.main()
