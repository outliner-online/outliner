"""Offline controls for placement; real OS negative controls run in regression.py."""
import unittest

from verdict import (CALIBRATION_LIMIT_PX, HORIZONTAL_TOLERANCE_PX, OVERLAP_TOLERANCE_PX, calibration_verdict,
                     failed_checks, placement_verdict, utf16_length)


def sample(glyph_left=200.0, top=300.0, panel_x=None, panel_y=None, text="亜々", reading="ああ"):
    line = dict(left=glyph_left, right=glyph_left + 48, top=top, bottom=top + 23)
    return dict(text=text, reading=reading, prefix="", keys=["space", "space", "Down"], font="400 16px Noto Sans CJK JP",
                glyph_left=glyph_left, line_rects=[line], segment_rects=[dict(line)],
                region=dict(left=glyph_left, right=glyph_left + 500, top=top, bottom=top + 23),
                viewport=dict(left=0, top=0, right=1500, bottom=1000),
                selection=dict(source="fcitx5-candidate-list", text=text,
                               segment=dict(index=0, start=0, end=len(text)), expected=text),
                panel=dict(x=glyph_left - 12 if panel_x is None else panel_x,
                           y=top + 27 if panel_y is None else panel_y, width=254, height=424))


def wrapped_sample(anchor=2):
    result = sample(panel_x=188, panel_y=327 + anchor * 24)
    result["line_rects"] = [dict(left=200, right=248, top=300 + index * 24, bottom=323 + index * 24)
                            for index in range(3)]
    result["segment_rects"] = [dict(rect) for rect in result["line_rects"]]
    return result


class PlacementVerdict(unittest.TestCase):
    def test_matched_placement_passes(self):
        verdict = placement_verdict(sample(), sample(), 1200)
        self.assertTrue(verdict["ok"], failed_checks(verdict))
        self.assertEqual(verdict["displacement_px"], 0)
        self.assertEqual(verdict["vertical_displacement_px"], 0)

    def test_rounding_inside_tolerance_passes(self):
        app = sample(glyph_left=200.4, panel_x=188 + HORIZONTAL_TOLERANCE_PX)
        self.assertTrue(placement_verdict(app, sample(), 1200)["ok"])

    def test_horizontal_displacement_without_overlap_fails(self):
        self.assertEqual(failed_checks(placement_verdict(sample(panel_x=248), sample(), 1200)),
                         ["no-additional-horizontal-displacement"])

    def test_vertical_displacement_without_overlap_fails(self):
        self.assertEqual(failed_checks(placement_verdict(sample(panel_y=387), sample(), 1200)),
                         ["no-additional-vertical-displacement"])

    def test_overlap_also_rejects_vertical_displacement(self):
        self.assertEqual(failed_checks(placement_verdict(sample(panel_y=308), sample(), 1200)),
                         ["application-panel-does-not-cover-composing-line", "no-additional-vertical-displacement"])

    def test_native_reference_can_touch_rounding_edge(self):
        native = sample(panel_y=323 - OVERLAP_TOLERANCE_PX)
        self.assertTrue(placement_verdict(native, native, 1200)["ok"])

    def test_wrapped_native_anchor_and_later_line_overlap(self):
        for anchor in (0, 2):
            with self.subTest(anchor=anchor):
                verdict = placement_verdict(wrapped_sample(anchor), wrapped_sample(anchor), 1200)
                self.assertTrue(verdict["ok"], failed_checks(verdict))
                self.assertEqual(verdict["anchor_index"], anchor)

    def test_stale_first_line_panel_cannot_pass_wrapped_reference(self):
        verdict = placement_verdict(wrapped_sample(0), wrapped_sample(2), 1200)
        self.assertIn("no-additional-vertical-displacement", failed_checks(verdict))
        self.assertIn("application-panel-does-not-cover-composing-line", failed_checks(verdict))

    def test_hidden_anchor_and_horizontal_overflow_are_rejected(self):
        app = sample()
        app["viewport"]["bottom"] = 310
        self.assertIn("application-anchor-line-visible", failed_checks(placement_verdict(app, sample(), 1200)))
        app = sample()
        app["region"]["right"] = 230
        self.assertIn("application-composition-within-text-region", failed_checks(placement_verdict(app, sample(), 1200)))

    def test_tiny_continuation_width_is_not_equivalent_layout(self):
        app = wrapped_sample()
        app["line_rects"][1]["left"] = 240
        verdict = placement_verdict(app, wrapped_sample(), 1200)
        self.assertIn("matched-composition-lines", failed_checks(verdict))

    def test_missing_room_below_invalidates_comparison(self):
        verdict = placement_verdict(sample(top=900), sample(top=900), 1200)
        self.assertIn("application-room-below", failed_checks(verdict))

    def test_mismatched_reference_is_rejected(self):
        for ref in [sample(reading="いい"), dict(sample(), prefix="prefix"), dict(sample(), keys=["space"]),
                    dict(sample(), font="16px serif"), sample(glyph_left=260, panel_x=248)]:
            self.assertFalse(placement_verdict(sample(), ref, 1200)["ok"])

    def test_different_native_candidate_is_rejected(self):
        self.assertEqual(failed_checks(placement_verdict(sample(text="ああ"), sample(text="あゝ"), 1200)),
                         ["matched-reference-native-selection"])

    def test_different_segment_and_missing_observation_are_rejected(self):
        for native in [None, dict(sample()["selection"], segment=dict(index=1, start=2, end=4))]:
            self.assertEqual(failed_checks(placement_verdict(dict(sample(), selection=native), sample(), 1200)),
                             ["matched-reference-native-selection"])

    def test_no_observed_native_anchor_fails(self):
        verdict = placement_verdict(sample(), sample(panel_y=280), 1200)
        self.assertIn("reference-anchor-line-observed", failed_checks(verdict))


class Calibration(unittest.TestCase):
    def points(self, error):
        return [dict(commanded=[x, 100], reported=[x + error, 100]) for x in (100, 400, 800)]

    def test_exact_and_rounding(self):
        self.assertTrue(calibration_verdict(self.points(0))["ok"])
        self.assertTrue(calibration_verdict(self.points(CALIBRATION_LIMIT_PX))["ok"])

    def test_offset_or_too_few_points(self):
        self.assertFalse(calibration_verdict(self.points(CALIBRATION_LIMIT_PX + 1))["ok"])
        self.assertFalse(calibration_verdict(self.points(0)[:2])["ok"])


class Utf16(unittest.TestCase):
    def test_astral(self):
        self.assertEqual(utf16_length("日本"), 2)
        self.assertEqual(utf16_length("🗾"), 2)


if __name__ == "__main__":
    unittest.main()
