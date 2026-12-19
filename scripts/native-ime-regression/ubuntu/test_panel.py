"""Offline controls at the same observation boundary as the live X11 preflight."""
import json
import unittest

from panel import PanelFailure, observe
from test_selection import observation


def frame():
    window = dict(id=10, pid=42, owner_pid=42, name="Fcitx5 Input Window",
                  types=["_NET_WM_WINDOW_TYPE_POPUP_MENU"], viewable=True, width=200, height=400)
    window["class"] = ["fcitx", "fcitx"]
    current = dict(compositions=3, composing=True, focused=True, preedit="私は日本人")
    return [window], current, observation()


class PanelLifecycle(unittest.TestCase):
    def setUp(self):
        self.windows, self.current, self.raw = frame()
        self.baseline = dict(sequence=6, context=self.raw["context"])
        self.trace = {}

    def read(self):
        return self.windows, self.current, self.raw

    def reject(self, reason, previous=None):
        with self.assertRaises(PanelFailure) as caught:
            observe(self.read, 42, 3, self.baseline, self.trace, previous, timeout=.02)
        self.assertEqual(str(caught.exception), reason)
        self.assertEqual(self.trace["outcome"], reason)

    def test_delayed_mapping_then_selection_then_down(self):
        hidden = [dict(self.windows[0], viewable=False)]
        frames = iter([(hidden, self.current, self.raw), (self.windows, self.current, {}), self.read()])
        first = observe(lambda: next(frames), 42, 3, self.baseline, self.trace)
        self.assertEqual([t["state"] for t in self.trace["transitions"]],
                         ["absent", "missing-selection", "observed"])
        self.assertEqual(first["native"]["text"], "日本")
        self.assertNotIn("日本", json.dumps(self.trace, ensure_ascii=False))
        self.raw.update(sequence=8, cursor=2, selected="二本")
        self.current["preedit"] = "私は二本人"
        changed = observe(self.read, 42, 3, first["native"], {}, first)
        self.assertEqual(changed["native"]["expected"], "私は二本人")

    def test_absent_times_out_even_with_valid_selection(self):
        self.windows.clear()
        self.reject("absent")
        self.assertTrue(self.trace["timed_out"])

    def test_spoof_alone_and_beside_real_panel(self):
        real = self.windows[0]
        self.windows = [dict(real, id=11, owner_pid=999)]
        self.reject("foreign")
        self.windows.append(real)
        self.reject("ambiguous")
        self.windows[0]["owner_pid"] = 42
        self.reject("ambiguous")

    def test_unfocused_or_replaced_composition(self):
        self.current["focused"] = False
        self.reject("inactive")
        self.current.update(focused=True, compositions=4)
        self.reject("stale-composition")

    def test_stale_or_foreign_native_selection(self):
        self.raw.update(sequence=6)
        self.reject("stale")
        self.raw.update(sequence=8, context=[99])
        self.reject("foreign-context")

    def test_redraw_and_window_replacement_cannot_prove_down(self):
        first = observe(self.read, 42, 3, self.baseline, {})
        self.baseline = first["native"]
        self.raw["sequence"] += 1
        self.reject("unchanged", first)
        self.windows = [dict(self.windows[0], id=11)]
        self.reject("foreign-panel", first)

    def test_inline_preedit_cannot_supply_or_override_candidate(self):
        self.raw["selected"] = ""
        self.reject("invalid-selection")
        self.raw["selected"] = "二本"
        self.reject("preedit-mismatch")
