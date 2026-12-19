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

    def prediction(self, browser):
        def prediction_panel(reading):
            before = dict(source="fcitx5-candidate-list", pid=10, focused=True, context=[1], sequence=1)
            observations = {phase: dict(window=20, owner=10, focused=True, composing=True, epoch=2,
                native=dict(before, sequence=2, size=1, cursor=-1, selected="", pieces=[dict(text=reading)]))
                for phase in ("mapped", "afterRelease", "dwell")}
            return dict(before=before, observations=observations, window=20, pid=10, previousEpoch=1,
                        receiver=dict(width=350), idle=dict(focused=True, value="prefix", selectionStart=6, selectionEnd=6),
                        keys=["a"], seconds=3, preedit=reading, selection=[7, 7],
                        mapped=[150, 125], afterRelease=[166, 125], dwell=[166, 125])

        scenarios = {}
        for label in ("mid", "edge", "cancel"):
            prefix, confirmed = "prefix", label != "cancel"
            text = prefix + ("あ"*5 if confirmed else "")
            glyph = dict(left=150, top=100, right=166, bottom=124)
            checks = dict(geometry=True, moved=True, single=True, continuation=True,
                          editing=True, mapped=True, afterRelease=True, dwell=True)
            scenarios[label] = dict(label=label, prefix=prefix, confirmed=confirmed,
                prior=dict(left=50, top=60), current=glyph, referenceCaret=glyph.copy(),
                priorPanel=prediction_panel("い"), application=prediction_panel("あ"),
                reference=prediction_panel("あ"), start=dict(width=350), referenceStart=dict(width=350),
                rows=1 if label == "mid" else 2, visibility=dict(ok=True, checked_glyphs=5),
                after=dict(canonical=text, rendered=text, selections=0, id="i",
                           cursors=[dict(itemId="i", offset=len(text), isActive=True)]), checks=checks)
        return dict(browser=browser, version="test", ime="Mozc", scenarios=scenarios, control=dict(checks, mapped=False))

    def test_predictions_required_even_with_passing_conversion(self):
        result = self.result(PLACEMENT + SELECTION)
        for browser in ("chrome", "firefox"):
            self.assertFalse(self.summarize(result, browser, None)[0])
            for field, value in (("mapped", None), ("mapped", [90, 125]), ("dwell", [166, 95]),
                                 ("keys", ["a", "space"]), ("seconds", 0)):
                evidence = self.prediction(browser)
                evidence["scenarios"]["edge"]["application"][field] = value
                self.assertFalse(self.summarize(result, browser, evidence)[0])
            evidence = self.prediction(browser)
            evidence["scenarios"]["mid"]["referenceStart"]["width"] += 10
            self.assertFalse(self.summarize(result, browser, evidence)[0])

    def test_release_only_displacement(self):
        for browser in ("chrome", "firefox"):
            evidence = self.prediction(browser)
            case = evidence["scenarios"]["edge"]
            case["application"]["afterRelease"][0] += 60
            self.assertFalse(self.summarize(self.result(PLACEMENT + SELECTION), browser, evidence)[0])
            from verdict import prediction_checks
            self.assertEqual(prediction_checks(case), dict(case["checks"], afterRelease=False))

    def test_each_prediction_stage_requires_coordinates_and_identity(self):
        for surface in ("application", "reference", "priorPanel"):
            for phase in ("mapped", "afterRelease", "dwell"):
                for field, value in (("focused", False), ("context", [2]), ("sequence", 1), ("cursor", 0),
                                     ("owner", 11), ("window", 21), ("epoch", 1), ("missing", None)):
                    evidence = self.prediction("chrome")
                    panel = evidence["scenarios"]["mid"][surface]
                    observation = panel["observations"][phase]
                    if field == "missing":
                        del panel[phase]
                    elif field in observation and field != "focused":
                        observation[field] = value
                    else:
                        observation["native"][field] = value
                    with self.subTest(surface=surface, phase=phase, field=field):
                        self.assertFalse(self.summarize(self.result(PLACEMENT + SELECTION), "chrome", evidence)[0])

    def summarize(self, result, target=None, evidence=None):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "results.json").write_text(json.dumps(result))
            for browser in ("firefox", "chrome"):
                prediction = evidence if browser == target else self.prediction(browser)
                if prediction:
                    (directory / browser).mkdir()
                    (directory / browser / "prediction.json").write_text(json.dumps(prediction))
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
