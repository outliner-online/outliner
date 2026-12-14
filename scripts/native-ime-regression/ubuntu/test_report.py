"""The summary requires native selection controls and measured wrapped x/y evidence."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("native_ime_report", Path(__file__).resolve().parents[1] / "report.py")
report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(report)

PLACEMENT = ["control-missing-and-foreign", "control-horizontal-displacement-without-overlap",
             "control-vertical-displacement-without-overlap", "control-overlap-without-horizontal-displacement"]
SELECTION = ["control-redraw-without-selection-change", "control-native-selection-preedit-mismatch",
             "control-native-selection-commit-mismatch", "control-unreadable-native-glyph"]
SCENARIOS = ("empty-confirm", "empty-cancel", "after-text-confirm", "after-text-cancel",
             "right-edge-confirm", "right-edge-cancel")


class NativeSelectionReport(unittest.TestCase):
    def result(self, controls):
        visibility = dict(ok=True, checked_glyphs=5)
        sample = dict(application=dict(text="候補続き", selection=dict(text="候補", segment=dict(index=0, start=0, end=2)),
                                       reading_visibility=visibility),
                      reference=dict(reading_visibility=visibility),
                      verdict=dict(ok=True, displacement_px=0, vertical_displacement_px=0, anchor_index=0,
                                   covered=dict(width=0, height=0)))
        return dict(status="PASSED", application=dict(verified=True, sha="abc"),
                    assertions=[dict(name="native-selection", passed=True)],
                    scenarios=[dict(label=label + "-application", samples=[sample] * 3,
                                    wrapped=dict(verified=True, line_counts=[2, 3, 2]))
                               for label in SCENARIOS],
                    negative_controls=[dict(name=name, failed=["expected-check"], rejected=True) for name in controls])

    def summarize(self, result):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "results.json").write_text(json.dumps(result))
            return report.ubuntu(directory)

    def test_old_placement_only_evidence_cannot_pass(self):
        self.assertFalse(self.summarize(self.result(PLACEMENT))[0])

    def test_every_selection_and_placement_control_is_required(self):
        for missing in PLACEMENT + SELECTION:
            with self.subTest(missing=missing):
                result = self.result([control for control in PLACEMENT + SELECTION if control != missing])
                self.assertFalse(self.summarize(result)[0])

    def test_complete_evidence_reports_native_text_segment_and_vertical_position(self):
        ok, _, lines = self.summarize(self.result(PLACEMENT + SELECTION))
        self.assertTrue(ok)
        text = "\n".join(lines)
        self.assertIn("\u0060候補\u0060", text)
        self.assertNotIn("\u0060候補続き\u0060", text)
        self.assertIn("Focused segment", text)
        self.assertIn("Vertical displacement px", text)
        self.assertIn("'start': 0, 'end': 2", text)

    def test_missing_edge_scenario_cannot_pass(self):
        for missing in ("right-edge-confirm", "right-edge-cancel"):
            result = self.result(PLACEMENT + SELECTION)
            result["scenarios"] = [scenario for scenario in result["scenarios"] if scenario["label"] != missing + "-application"]
            self.assertFalse(self.summarize(result)[0])

    def test_scenario_named_wrapped_without_measured_wrap_cannot_pass(self):
        for evidence in ({}, dict(verified=True, line_counts=[1, 1, 1]), dict(verified=False, line_counts=[2, 3, 2])):
            result = self.result(PLACEMENT + SELECTION)
            result["scenarios"][-1]["wrapped"] = evidence
            self.assertFalse(self.summarize(result)[0])

    def test_missing_vertical_observation_or_anchor_cannot_pass(self):
        for missing in ("vertical_displacement_px", "anchor_index"):
            result = self.result(PLACEMENT + SELECTION)
            result["scenarios"][-1]["samples"][1]["verdict"].pop(missing)
            self.assertFalse(self.summarize(result)[0])

    def test_unreadable_or_unmeasured_native_text_cannot_pass(self):
        for evidence in ({}, dict(ok=False, checked_glyphs=5), dict(ok=True, checked_glyphs=0)):
            result = self.result(PLACEMENT + SELECTION)
            result["scenarios"][-1]["samples"][0]["application"]["reading_visibility"] = evidence
            self.assertFalse(self.summarize(result)[0])

    def test_missing_composition_stage_cannot_pass(self):
        result = self.result(PLACEMENT + SELECTION)
        result["scenarios"][-1]["samples"] = result["scenarios"][-1]["samples"][:1]
        self.assertFalse(self.summarize(result)[0])

    def test_zero_assertions_cannot_report_success(self):
        result = self.result(PLACEMENT + SELECTION)
        result["assertions"] = []
        ok, verdict, lines = self.summarize(result)
        self.assertFalse(ok)
        self.assertFalse(verdict["ok"])
        self.assertIn("Assertions: 0 passed, 0 failed", "\n".join(lines))


if __name__ == "__main__":
    unittest.main()
