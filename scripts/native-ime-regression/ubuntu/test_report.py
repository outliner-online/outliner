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
        return dict(status="PASSED", application=dict(verified=True, sha="abc", tree="def"), harness=dict(sha="abc"),
                    assertions=[dict(name="native-selection", passed=True)],
                    scenarios=[dict(label=label + "-application", samples=[sample] * 3,
                                    wrapped=dict(verified=True, line_counts=[2, 3, 2]))
                               for label in SCENARIOS],
                    negative_controls=[dict(name=name, failed=["expected-check"], rejected=True) for name in controls])

    def prediction(self, browser):
        def prediction_panel(reading):
            before = dict(source="fcitx5-candidate-list", pid=10, focused=True, context=[1], sequence=1)
            observations = {phase: dict(window=20, elapsed=3 if phase == "dwell" else 0, owner=10, focused=True, composing=True, epoch=2,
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
        edge = scenarios["edge"]
        for key in ("application", "reference"):
            for phase in ("afterRelease", "dwell"):
                panel = edge[key]
                panel["observations"][phase]["bounds"] = dict(
                    phase=phase, window=20, screen=[300, 200], panel=[166, 125, 80, 50], size=[80, 50],
                    border=0, rects=[edge["current"].copy()])
        from verdict import PROBES
        points = [dict(commanded=list(p), reported=list(p)) for p in PROBES]
        for i, case in enumerate(scenarios.values()):
            for j, key in enumerate(("priorPanel", "application", "reference")):
                case[key]["command"] = 3+3*i+j
        return dict(revisionCommand=0, sha="abc", tree="def", dpr=1, tolerance=[0, 0],
                    calibration=dict(reference=points, application=points),
                    browser=browser, version="test", ime="Mozc", scenarios=scenarios, control=dict(checks, mapped=False))

    def test_prediction_limits(self):
        def passes(evidence):
            return self.summarize(self.result(PLACEMENT + SELECTION), evidence["browser"], evidence)[0]

        for browser in ("chrome", "firefox"):
            for label in ("mid", "edge", "cancel"):
                for phase in ("mapped", "afterRelease", "dwell"):
                    edge = browser == "chrome" and label == "edge" and phase != "mapped"
                    for axis, deltas in enumerate(((-17, -16, 16, 17), (-1, 1))):
                        for delta in deltas:
                            with self.subTest(browser=browser, label=label, phase=phase, axis=axis, delta=delta):
                                evidence = self.prediction(browser)
                                app = evidence["scenarios"][label]["application"]
                                app[phase][axis] += delta
                                if edge:
                                    app["observations"][phase]["bounds"]["panel"][:2] = app[phase]
                                self.assertEqual(passes(evidence), axis == 0 and abs(delta) == 16)
        for phase in ("afterRelease", "dwell"):
            for key in ("application", "reference"):
                for field, value in (("screen", [245, 200]), ("rects", []), ("border", 1),
                                     ("phase", "mapped"), ("panel", [150, 125, 80, 50]),
                                     ("size", [0, 50]), ("window", 21)):
                    evidence = self.prediction("chrome")
                    panel = evidence["scenarios"]["edge"][key]
                    panel["observations"][phase]["bounds"][field] = value
                    self.assertFalse(passes(evidence))
                evidence = self.prediction("chrome")
                case = evidence["scenarios"]["edge"]
                bounds = case[key]["observations"][phase]["bounds"]
                bounds["size"][0] = bounds["panel"][2] = 135
                self.assertFalse(passes(evidence))
                bounds["size"][0] = bounds["panel"][2] = 80
                for side in ("application", "reference"):
                    panel = case[side]
                    panel[phase] = [150 if side == key else 166, 123]
                    panel["observations"][phase]["bounds"]["panel"][:2] = panel[phase]
                self.assertFalse(passes(evidence))
        evidence = self.prediction("chrome")
        case = evidence["scenarios"]["edge"]
        app = case["application"]
        for phase in ("afterRelease", "dwell"):
            app[phase][0] = app["observations"][phase]["bounds"]["panel"][0] = 150
        self.assertTrue(passes(evidence))
        app["observations"]["dwell"]["elapsed"] = 2.99
        self.assertFalse(passes(evidence))
        app["observations"]["dwell"]["elapsed"] = 3
        app["observations"]["afterRelease"]["epoch"] += 1
        self.assertFalse(passes(evidence))
        evidence = self.prediction("firefox")
        evidence["calibration"]["application"] = json.loads(json.dumps(evidence["calibration"]["reference"]))
        evidence["calibration"]["application"][1]["reported"][0] += 1
        evidence["calibration"]["application"][1]["reported"][1] += 1
        evidence["tolerance"] = [1, 1]
        point = evidence["scenarios"]["mid"]["application"]["mapped"]
        point[0] += 16
        point[1] += 1
        self.assertTrue(passes(evidence))
        point[1] += 1
        self.assertFalse(passes(evidence))
        point[1] -= 1
        point[0] += 1
        self.assertFalse(passes(evidence))
        for field, value in (("revisionCommand", 1), ("sha", "old"), ("tree", "old"), ("tolerance", [2, 2]), ("calibration", {})):
            evidence = self.prediction("chrome")
            evidence[field] = value
            self.assertFalse(passes(evidence))

    def test_rejects_old_failed_verdict_for_coordinates_now_within_tolerance(self):
        evidence = self.prediction("chrome")
        case = evidence["scenarios"]["cancel"]
        for phase in ("afterRelease", "dwell"):
            case["application"][phase][0] += 16
            case["checks"][phase] = False
        self.assertFalse(self.summarize(self.result(PLACEMENT + SELECTION), "chrome", evidence)[0])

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
            self.assertEqual(prediction_checks(case, browser, evidence["tolerance"]), dict(case["checks"], afterRelease=False))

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
                    commands = [dict(args=["git", "-C", ".", "rev-parse", ref], output=sha)
                                for ref, sha in (("HEAD", "abc"), ("HEAD^{tree}", "def"))] + [{}]
                    commands += [dict(args=["xdotool", "type", "--clearmodifiers", "--delay", "60", char])
                                for char in "iaa"*3]
                    (directory / browser / "commands.json").write_text(json.dumps(commands))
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
        self.assertIn("X tolerance 16 px, Y tolerance 0 px", text)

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
