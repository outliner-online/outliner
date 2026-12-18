"""Exercise the measured fields used by the two hosted step records."""
import json
import tempfile
import unittest
from pathlib import Path

from evidence import application, reference
from panel import observe
from test_panel import frame
import test_report


class MeasuredEvidence(unittest.TestCase):
    def test_reference_requires_valid_change_controls_and_head(self):
        windows, current, raw = frame()
        trace = {}
        first = observe(frame, 42, 3, dict(sequence=6, context=raw["context"]), trace)
        current["preedit"] = "私は二本人"
        raw.update(sequence=8, cursor=2, selected="二本")
        changed = observe(lambda: (windows, current, raw), 42, 3, first["native"], {}, first)
        sample = dict(before_selection=first["native"], selection=changed["native"],
                      text=current["preedit"], compositions=3, panel=changed["panel"])
        controls = [dict(name=name, rejected=True) for name in test_report.SELECTION]
        controls.extend(dict(name="control-" + reason, rejected=True, trace=dict(outcome=reason))
                        for reason in ("absent", "stale", "foreign", "ambiguous"))
        controls.append(dict(name="control-delayed", trace=dict(transitions=[
            dict(state="absent"), dict(state="observed")])))
        result = dict(ok=True, sha="abc", assertions=[dict(passed=True)], controls=controls, samples=[sample] * 3)
        self.assertEqual(reference(result, "abc"), "composition=active selected=2 changed=3 controls=passed")
        with self.assertRaises(ValueError):
            reference(result, "def")
        controls[0]["rejected"] = False
        with self.assertRaises(ValueError):
            reference(result, "abc")
        controls[0]["rejected"] = True
        sample["selection"] = first["native"]
        with self.assertRaises(ValueError):
            reference(result, "abc")

    def test_application_uses_complete_ubuntu_verdict_and_served_sha(self):
        result = test_report.NativeSelectionReport().result(test_report.SELECTION + test_report.PLACEMENT)
        result.update(harness=dict(sha="abc"), scenario_errors=[])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "results.json"
            path.write_text(json.dumps(result))
            self.assertEqual(application(root, "abc"), "browser=firefox engine=fcitx5-mozc scenarios=6 controls=passed")
            with self.assertRaises(ValueError):
                application(root, "def")
            result["scenarios"].pop()
            path.write_text(json.dumps(result))
            with self.assertRaises(ValueError):
                application(root, "abc")
