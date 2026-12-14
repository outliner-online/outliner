"""Solid IME backgrounds cannot pass the fixed kana readability observation."""
import unittest

from verdict import MIN_GLYPH_CONTRAST, glyph_visibility_verdict


class NativeGlyphVisibility(unittest.TestCase):
    def test_dark_strokes_and_light_selected_strokes_pass(self):
        result = glyph_visibility_verdict([dict(contrast=210), dict(contrast=180)])
        self.assertTrue(result["ok"])
        self.assertEqual(result["checked_glyphs"], 2)

    def test_one_missing_glyph_fails_even_with_other_visible_text(self):
        result = glyph_visibility_verdict([dict(contrast=210), dict(contrast=0)])
        self.assertFalse(result["ok"])
        self.assertEqual(result["failed_glyphs"], [1])

    def test_solid_light_or_dark_background_is_not_text(self):
        self.assertFalse(glyph_visibility_verdict([dict(contrast=0)])["ok"])

    def test_threshold_is_fixed(self):
        self.assertTrue(glyph_visibility_verdict([dict(contrast=MIN_GLYPH_CONTRAST)])["ok"])
        self.assertFalse(glyph_visibility_verdict([dict(contrast=MIN_GLYPH_CONTRAST - 1)])["ok"])

    def test_native_panel_occlusion_is_explicit_not_glyph_evidence(self):
        result = glyph_visibility_verdict([dict(contrast=200), dict(contrast=0, excluded="native-panel")])
        self.assertTrue(result["ok"])
        self.assertEqual(result["checked_glyphs"], 1)
        self.assertFalse(glyph_visibility_verdict([dict(contrast=0, excluded="native-panel")])["ok"])

    def test_missing_pixels_and_impossible_ranges_fail(self):
        for evidence in ([], [{}], [dict(contrast=256)], [dict(contrast=float("nan"))]):
            self.assertFalse(glyph_visibility_verdict(evidence)["ok"])


if __name__ == "__main__":
    unittest.main()
