"""Strict native placement verdict for a matched soft-wrapping textarea pair.

All coordinates are X11 screen pixels after trusted pointer calibration at DPR 1.
The normal reference determines which visual line the platform anchors to; the
application must match that same line, including both horizontal and vertical offsets.
"""
from selection import matched_selection

# Coordinate rounding is declared before observations, never fitted to them.
CALIBRATION_LIMIT_PX = 1
# A relative offset combines an integer X11 coordinate and a sub-pixel layout
# coordinate. The difference between two such offsets carries less than 2px.
HORIZONTAL_TOLERANCE_PX = 2
VERTICAL_TOLERANCE_PX = 2
OVERLAP_TOLERANCE_PX = 2
ROOM_BELOW_MARGIN_PX = 8

# The fixed high-contrast kana corpus must contain strokes in each unobscured glyph's
# interior. Solid native backgrounds do not establish that glyphs are readable.
MIN_GLYPH_CONTRAST = 48


def glyph_visibility_verdict(glyphs):
    visible = [(index, glyph) for index, glyph in enumerate(glyphs) if not glyph.get("excluded")]
    failed = [index for index, glyph in visible
              if not isinstance(glyph.get("contrast"), (int, float))
              or not MIN_GLYPH_CONTRAST <= glyph["contrast"] <= 255]
    return dict(ok=bool(visible) and not failed, checked_glyphs=len(visible), total_glyphs=len(glyphs),
                failed_glyphs=failed, minimum_contrast=MIN_GLYPH_CONTRAST)


def utf16_length(text):
    return len(text.encode("utf-16-le")) // 2


def calibration_verdict(points):
    """points: [{commanded:[x,y], reported:[x,y]}] in screen pixels."""
    errors = [max(abs(p["reported"][0] - p["commanded"][0]), abs(p["reported"][1] - p["commanded"][1]))
              for p in points]
    ok = len(points) >= 3 and max(errors) <= CALIBRATION_LIMIT_PX
    return dict(ok=ok, max_error_px=max(errors) if errors else None, limit_px=CALIBRATION_LIMIT_PX,
                points=len(points))


def _intersection(a, b):
    width = min(a["right"], b["right"]) - max(a["left"], b["left"])
    height = min(a["bottom"], b["bottom"]) - max(a["top"], b["top"])
    return max(0.0, width), max(0.0, height)


def coverage(panel, line_rects):
    """Largest covered extent of one supplied visual-line rectangle."""
    worst = dict(width=0.0, height=0.0)
    for rect in line_rects:
        width, height = _intersection(panel, rect)
        if min(width, height) > min(worst["width"], worst["height"]):
            worst = dict(width=width, height=height)
    return worst


def panel_rect(window):
    return dict(left=window["x"], top=window["y"], right=window["x"] + window["width"],
                bottom=window["y"] + window["height"])


def matching_rects(left, right):
    return bool(left) and len(left) == len(right) and all(
        abs(a[key] - b[key]) <= HORIZONTAL_TOLERANCE_PX
        for a, b in zip(left, right) for key in ("left", "top", "right", "bottom"))


def anchor_index(reference):
    """Select the native reference's anchored line, not an application's claimed anchor.

    With room below every composing line, the platform's panel is below its anchor.
    A selected clause can itself wrap. Use the nearest preceding visual line of that
    independently observed native clause; later non-active lines may be covered.
    """
    eligible = [(index, rect) for index, rect in enumerate(reference["segment_rects"])
                if rect["bottom"] <= reference["panel"]["y"] + OVERLAP_TOLERANCE_PX]
    return max(eligible, key=lambda pair: pair[1]["bottom"])[0] if eligible else None


def placement_verdict(app, reference, screen_height):
    """Fail unless native selection, wrapped layout and both anchor offsets agree."""
    checks = []

    def check(name, passed, **measured):
        checks.append(dict(name=name, passed=bool(passed), **measured))

    check("matched-reference-reading", app["reading"] == reference["reading"]
          and app["keys"] == reference["keys"] and app["prefix"] == reference["prefix"],
          app_reading=app["reading"], reference_reading=reference["reading"],
          app_prefix=app["prefix"], reference_prefix=reference["prefix"])
    comparable = bool(app.get("selection") and reference.get("selection")) \
        and matched_selection(app["selection"], reference["selection"])
    check("matched-reference-native-selection", comparable,
          application=app.get("selection"), reference=reference.get("selection"))
    check("matched-reference-font", app["font"] == reference["font"], app_font=app["font"],
          reference_font=reference["font"])
    check("matched-input-start", abs(app["glyph_left"] - reference["glyph_left"]) <= HORIZONTAL_TOLERANCE_PX
          and abs(app["line_rects"][0]["top"] - reference["line_rects"][0]["top"]) <= VERTICAL_TOLERANCE_PX,
          app_start=[app["glyph_left"], app["line_rects"][0]["top"]],
          reference_start=[reference["glyph_left"], reference["line_rects"][0]["top"]])
    check("matched-text-region-width", abs((app["region"]["right"] - app["region"]["left"])
          - (reference["region"]["right"] - reference["region"]["left"])) <= HORIZONTAL_TOLERANCE_PX,
          application=app["region"], reference=reference["region"])
    # Different selected strings cannot supply a like-for-like placement comparison.
    # This remains a failed verdict and can only enter the bounded native-match retry.
    if comparable:
        check("matched-composition-lines", matching_rects(app["line_rects"], reference["line_rects"]),
              application=app["line_rects"], reference=reference["line_rects"])
        check("matched-focused-segment-lines", matching_rects(app["segment_rects"], reference["segment_rects"]),
              application=app["segment_rects"], reference=reference["segment_rects"])
    index = anchor_index(reference)
    check("reference-anchor-line-observed", index is not None, segment_rects=reference["segment_rects"],
          panel=reference["panel"])
    anchors = {}
    for label, sample in (("application", app), ("reference", reference)):
        line_bottom = max(r["bottom"] for r in sample["line_rects"])
        check(f"{label}-room-below", screen_height - line_bottom >= sample["panel"]["height"] + ROOM_BELOW_MARGIN_PX,
              line_bottom=line_bottom, panel_height=sample["panel"]["height"], screen_height=screen_height)
        check(f"{label}-composition-within-text-region", all(
            rect["left"] >= sample["region"]["left"] - HORIZONTAL_TOLERANCE_PX
            and rect["right"] <= sample["region"]["right"] + HORIZONTAL_TOLERANCE_PX
            for rect in sample["line_rects"]), region=sample["region"], line_rects=sample["line_rects"])
        if not comparable:
            continue
        present = index is not None and index < len(sample["segment_rects"])
        check(f"{label}-anchor-line-present", present, anchor_index=index)
        if not present:
            continue
        anchor = anchors[label] = sample["segment_rects"][index]
        viewport = sample["viewport"]
        check(f"{label}-anchor-line-visible", all(
            anchor[key] >= viewport[key] - OVERLAP_TOLERANCE_PX for key in ("left", "top"))
            and all(anchor[key] <= viewport[key] + OVERLAP_TOLERANCE_PX for key in ("right", "bottom")),
            anchor=anchor, viewport=viewport)
        covered = coverage(panel_rect(sample["panel"]), [anchor])
        check(f"{label}-panel-does-not-cover-composing-line",
              min(covered.values()) <= OVERLAP_TOLERANCE_PX,
              covered_width=covered["width"], covered_height=covered["height"], anchor=anchor,
              tolerance_px=OVERLAP_TOLERANCE_PX)
    displacement = vertical = None
    if comparable and len(anchors) == 2:
        displacement = (app["panel"]["x"] - anchors["application"]["left"]) \
            - (reference["panel"]["x"] - anchors["reference"]["left"])
        vertical = (app["panel"]["y"] - anchors["application"]["bottom"]) \
            - (reference["panel"]["y"] - anchors["reference"]["bottom"])
        check("no-additional-horizontal-displacement", abs(displacement) <= HORIZONTAL_TOLERANCE_PX,
              displacement_px=displacement, tolerance_px=HORIZONTAL_TOLERANCE_PX)
        check("no-additional-vertical-displacement", abs(vertical) <= VERTICAL_TOLERANCE_PX,
              displacement_px=vertical, tolerance_px=VERTICAL_TOLERANCE_PX)
    covered = coverage(panel_rect(app["panel"]), [anchors["application"]]) if "application" in anchors else None
    return dict(ok=all(c["passed"] for c in checks), checks=checks, displacement_px=displacement,
                vertical_displacement_px=vertical, anchor_index=index, anchors=anchors, covered=covered)


def failed_checks(verdict):
    return [c["name"] for c in verdict["checks"] if not c["passed"]]


def panel_point(sample, phase):
    point = sample.get(phase)
    return isinstance(point, list) and len(point) == 2 and all(type(n) is int for n in point)


def prediction_identity(sample, reading):
    """An unselected prediction belongs to a fresh focused input epoch."""
    before = sample["before"]
    pid = sample["pid"]
    sequence = before["sequence"]
    if not (pid > 0 and before["focused"] is True and before["context"]
            and before["pid"] == pid and before["source"] == "fcitx5-candidate-list"
            and sample["window"] > 0):
        return False
    release = sample["observations"]["afterRelease"]["elapsed"]
    dwell = sample["observations"]["dwell"]["elapsed"]
    if not (all(type(t) in (int, float) for t in (release, dwell, sample["seconds"]))
            and 0 <= release <= dwell-3 and dwell <= sample["seconds"] < float("inf")):
        return False
    for phase in ("mapped", "afterRelease", "dwell"):
        observation = sample["observations"][phase]
        native = observation["native"]
        if not (observation["window"] == sample["window"] and observation["owner"] == pid
                and observation["focused"] is True and observation["composing"] is True
                and observation["epoch"] == sample["previousEpoch"] + 1
                and native["context"] == before["context"] and native["pid"] == pid
                and native["source"] == before["source"] and native["focused"] is True
                and native["sequence"] > before["sequence"] and native["sequence"] >= sequence
                and native["size"] > 0 and native["cursor"] == -1 and native["selected"] == ""
                and "".join(piece["text"] for piece in native["pieces"]) == reading):
            return False
        sequence = native["sequence"]
    return True


PROBES = [(320, 320), (700, 400), (1100, 600), (450, 500)]
PREDICTION_HORIZONTAL_TOLERANCE_PX = 16


def prediction_limits(calibration):
    # Bound relative error by the sum of measured per-surface residuals on each axis.
    limits = [0, 0]
    for surface in ("reference", "application"):
        points = calibration[surface]
        if ([p["commanded"] for p in points] != [list(xy) for xy in PROBES]
                or any(type(p["reported"]) is not list or len(p["reported"]) != 2
                       or any(type(n) is not int for n in p["reported"]) for p in points)
                or not calibration_verdict(points)["ok"]):
            raise ValueError("invalid screen calibration")
        for i in range(2):
            limits[i] += max(abs(p["reported"][i]-p["commanded"][i]) for p in points)
    return limits


def clear_edge(sample, phase, glyph):
    try:
        b = sample["observations"][phase]["bounds"]
        w, h = b["screen"]
        if not all(type(n) is int for n in b["size"]):
            return False
        x, y, width, height = b["panel"]
        if not all(type(n) is int for n in (w, h, x, y, width, height, b["border"])):
            return False
        if (b["phase"] != phase or b["window"] != sample["window"]
                or b["border"] != 0 or [x, y] != sample[phase] or [width, height] != b["size"]
                or not (0 <= x < x+width <= w and 0 <= y < y+height <= h)):
            return False
        rect, = b["rects"]
        if rect != glyph:
            return False
        left, top, right, bottom = (rect[k] for k in ("left", "top", "right", "bottom"))
        return (all(type(n) in (float, int) for n in (left, top, right, bottom))
                and 0 <= left < right <= w and 0 <= top < bottom <= h
                and (x+width <= left or x >= right or y+height <= top or y >= bottom))
    except (KeyError, TypeError, ValueError):
        return False


def prediction_checks(case, browser, limits):
    """Same calibrated viewport and item origin, so compare absolute X11 pixels."""
    app, ref = case["application"], case["reference"]
    current, prior = case["current"], case["prior"]
    start, prefix = case["start"], case["prefix"]
    expected = prefix + ("あ"*5 if case["confirmed"] else "")
    after = case["after"]
    checks = dict(
        geometry=start == app["receiver"] == ref["receiver"] == case["referenceStart"] and start["width"] > 0
                 and all(abs(current[k] - case["referenceCaret"][k]) <= 1/32
                         for k in ("left", "top", "right", "bottom")),
        moved=prediction_identity(case["priorPanel"], "い")
              and all(panel_point(case["priorPanel"], phase) for phase in ("mapped", "afterRelease", "dwell"))
              and abs(current["left"]-prior["left"]) > 40 and abs(current["top"]-prior["top"]) > 20,
        single=all(s["idle"]["focused"] is True and s["idle"]["value"] == prefix
                   and s["idle"]["selectionStart"] == s["idle"]["selectionEnd"] == len(prefix)
                   and s["keys"] == ["a"] and s["preedit"] == "あ" and s["seconds"] >= 3
                   and s["selection"] == [len(prefix)+1]*2 and prediction_identity(s, "あ") for s in (app, ref)),
        continuation=case["visibility"]["ok"] and case["visibility"]["checked_glyphs"] == 5
                     and (case["rows"] == 1 if case["label"] == "mid" else case["rows"] >= 2),
        editing=after["canonical"] == after["rendered"] == expected and not after["selections"]
                and after["cursors"] == [dict(itemId=after["id"], offset=len(expected), isActive=True)])
    for phase in ("mapped", "afterRelease", "dwell"):
        if not all(panel_point(s, phase) for s in (app, ref)):
            checks[phase] = False
            continue
        edge = (browser == "chrome" and case["label"] == "edge" and case["confirmed"] is True
                and phase in ("afterRelease", "dwell"))
        checks[phase] = (abs(app[phase][1]-ref[phase][1]) <= limits[1]
                         and abs(app[phase][0]-ref[phase][0]) <= PREDICTION_HORIZONTAL_TOLERANCE_PX)
        if edge:
            checks[phase] &= (clear_edge(app, phase, current)
                              and clear_edge(ref, phase, case["referenceCaret"])
                              and app["observations"][phase]["bounds"]["screen"]
                              == ref["observations"][phase]["bounds"]["screen"])
    return checks
