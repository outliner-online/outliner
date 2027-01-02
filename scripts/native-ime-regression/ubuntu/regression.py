"""Automated Ubuntu/X11 Firefox + Fcitx5 native IME regression for Issue #5501 (AS-002).

Graphical Firefox, OS-level XTest keystrokes, real Fcitx5/Mozc composition through the GTK
frontend, and the native candidate panel read back from the X server. Selenium only
navigates and reads the page; it never dispatches composition events, supplies Japanese
text, focuses the production receiver, or changes the application under test. The only
page mutation is the deliberately defective style injected in the negative-control runs,
which is removed and verified absent afterwards.
"""
import json
import os
import subprocess
import sys
import time
import traceback
from pathlib import Path

from PIL import Image
from loguru import logger
from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service

from identity import NativeDesktop, native_candidates, require_native_candidate
from panel import PanelFailure, observe, validate_context
from selection import selection, selection_changed, matches_preedit, matches_commit
from verdict import (HORIZONTAL_TOLERANCE_PX, VERTICAL_TOLERANCE_PX, OVERLAP_TOLERANCE_PX, CALIBRATION_LIMIT_PX, ROOM_BELOW_MARGIN_PX,
                     calibration_verdict, failed_checks, placement_verdict, utf16_length, glyph_visibility_verdict)

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
GECKODRIVER = os.environ.get("IME_GECKODRIVER", str(ROOT / "work/native-ime/geckodriver"))
OUT = Path(os.environ["IME_ARTIFACTS"])
OUT.mkdir(parents=True, exist_ok=True)
logger.remove()
logger.add(sys.stdout, format="{time:HH:mm:ss} {level} {message}")
logger.add(OUT / "native-regression.log", encoding="utf-8", format="{time} {level} {message}")
FCITX_PID = int(os.environ["IME_FCITX_PID"])
APP_URL = os.environ.get("IME_APP_URL", "http://127.0.0.1:7090/demo/Welcome")
REFERENCE_URL = os.environ.get("IME_REFERENCE_URL", "http://127.0.0.1:8765/reference.html")
# Short -> long -> shrunk within one composition. Each stage converts, opens the native
# panel, changes its selection and samples placement.
STAGES = [("short", "a" * 5, 0), ("long", "a" * 35, 0), ("shrunk", "", 30)]
RUNS = [("empty-confirm", "", "confirm"), ("empty-cancel", "", "cancel"),
        ("after-text-confirm", "prefix", "confirm"), ("after-text-cancel", "prefix", "cancel"),
        ("right-edge-confirm", None, "confirm"), ("right-edge-cancel", None, "cancel")]
NEGATIVE_STYLE_ID = "native-ime-negative-control"

driver = desktop = None
handles = {}
last_item = {"id": None}  # The most recent item the harness created through the editor UI.
assertions = []
log = []


class Failed(AssertionError):
    pass


class ReferenceMismatch(Failed):
    """A complete run with valid editing outcomes but an incomparable native selection."""

    def __init__(self, result):
        super().__init__("Native selection differs from reference")
        self.result = result


def save(name, value):
    (OUT / f"{name}.json").write_text(json.dumps(value, ensure_ascii=False, indent=2))


def record(name, passed, **measured):
    entry = dict(name=name, passed=bool(passed), **measured)
    assertions.append(entry)
    detail = json.dumps(measured, ensure_ascii=False, default=str)
    logger.info("PASS {}", name) if passed else logger.error("FAIL {} {}", name, detail[:3000])
    if not passed:
        raise Failed(f"{name}: {json.dumps(measured, ensure_ascii=False)[:2000]}")
    return entry


def command(*args):
    result = subprocess.run(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=True)
    log.append(dict(time=time.monotonic(), args=list(args), output=result.stdout))
    return result.stdout.strip()


def wait(predicate, description, timeout=15):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        try:
            last = predicate()
            if last:
                return last
        except Exception as error:  # Transient read during re-render; the deadline still applies.
            last = repr(error)
        time.sleep(.1)
    raise Failed(f"Timed out: {description}; last={last!r}"[:2000])


def when(value, predicate):
    """``value`` if ``predicate(value)`` holds, else None (for ``wait`` conditions)."""
    return value if predicate(value) else None


def key(name):
    command("xdotool", "key", "--clearmodifiers", name)


def type_text(text):
    if text:
        command("xdotool", "type", "--clearmodifiers", "--delay", "60", text)


def ime(on):
    command("fcitx5-remote", "-s", "mozc") if on else None
    command("fcitx5-remote", "-o" if on else "-c")
    if on:
        record("mozc-active", command("fcitx5-remote", "-n") == "mozc")
        key("Hiragana")  # Explicit OS mode selection; fresh Mozc profiles may start in direct mode.


def tab(name):
    driver.switch_to.window(handles[name])
    driver.execute_script((HERE / "probe.js").read_text())
    driver.execute_script((HERE / "layout.js").read_text())


def screen():
    return driver.execute_script("return {x: mozInnerScreenX, y: mozInnerScreenY, dpr: devicePixelRatio}")


def state(selector):
    return driver.execute_script("""
      const el = document.querySelector(arguments[0]), p = window.__nativeImeProbe;
      return {focused: document.hasFocus() && document.activeElement === el, composing: p.composing,
              preedit: p.preedit, compositions: p.compositions, events: p.events.length,
              value: el ? el.value : null, wrap: el ? el.getAttribute('wrap') : null,
              selectionStart: el ? el.selectionStart : null, selectionEnd: el ? el.selectionEnd : null,
              documentWidth: document.documentElement.scrollWidth,
              className: el ? el.className : null, style: el ? el.getAttribute('style') : null,
              minWidth: el ? getComputedStyle(el).minWidth : null};
    """, selector)


def park_pointer(label):
    """Keep both tabs free of pointer-driven layout changes before measuring input."""
    def hovered_rows():
        return driver.execute_script("""
          return [...document.querySelectorAll(".outliner-item:hover")].map(row => {
            const box = row.getBoundingClientRect();
            const button = [...row.querySelectorAll(".comment-button")]
              .find(button => button.closest(".outliner-item") === row);
            return {id: row.dataset.itemId, active: row.dataset.active,
              top: box.top, height: box.height, buttonHeight: button?.getBoundingClientRect().height ?? 0};
          });
        """)
    before = hovered_rows()
    geometry = desktop.root.get_geometry()
    point = [geometry.width - 10, geometry.height - 10]
    # On mobile, hovering a non-active row displays its comment button and adds
    # a whole flex row. Moving to the reference then removes that height again.
    # Use a real OS pointer movement, leaving application CSS and focus untouched.
    command("xdotool", "mousemove", *map(str, point))
    wait(lambda: not hovered_rows(), f"{label}: pointer leaves outline hover layout")
    pointer = desktop.root.query_pointer()
    after = hovered_rows()
    record(f"{label}-pointer-outside-outline-hover",
           [pointer.root_x, pointer.root_y] == point and not after,
           point=point, before=before, after=after)


def os_click(x, y):
    command("xdotool", "mousemove", str(round(x)), str(round(y)), "click", "1")
    park_pointer("os-click")


def capture(label):
    path = OUT / f"{label}.png"
    desktop.screenshot(str(path))
    return path


def crop(path, rect, label):
    image = Image.open(path)
    box = tuple(round(v) for v in (rect["left"], rect["top"], rect["right"], rect["bottom"]))
    record(f"{label}-inside-desktop", box[0] >= 0 and box[1] >= 0 and box[2] <= image.width and box[3] <= image.height,
           box=box)
    region = image.crop(box)
    region.save(OUT / f"{label}.png")
    return region


def ink(region):
    """Dark (text) pixels in an RGB region."""
    return sum(1 for pixel in region.convert("L").getdata() if pixel < 140)


def reading_paint_barrier(selector, label):
    """Wait for native state and two rendering frames, never for a passing screenshot."""
    current = wait(lambda: when(state(selector), lambda s: s["composing"] and s["focused"]
                               and bool(s["preedit"]) and s["value"].endswith(s["preedit"])),
                   f"{label}: native value contains the complete reading")
    observation = driver.execute_async_script("""
      const selector = arguments[0], done = arguments[arguments.length - 1];
      const snapshot = () => {
        const el = document.querySelector(selector), probe = window.__nativeImeProbe;
        return {value: el.value, preedit: probe.preedit, compositions: probe.compositions,
          composing: probe.composing, focused: document.hasFocus() && document.activeElement === el,
          selectionStart: el.selectionStart, selectionEnd: el.selectionEnd};
      };
      const before = snapshot(), frames = [];
      let completed = false;
      const finish = value => {
        if (completed) return;
        completed = true;
        clearTimeout(deadline);
        done(value);
      };
      const deadline = setTimeout(() => finish({before, frames, error: "Rendering frames timed out"}), 2000);
      requestAnimationFrame(time => {
        frames.push(time);
        requestAnimationFrame(time => {
          frames.push(time);
          finish({before, after: snapshot(), frames});
        });
      });
    """, selector)
    fields = ("value", "preedit", "compositions", "composing", "focused", "selectionStart", "selectionEnd")
    expected = {field: current[field] for field in fields}
    frames = observation.get("frames", [])
    record(f"{label}-native-reading-stable-through-paint",
           not observation.get("error") and len(frames) == 2 and frames[1] > frames[0]
           and observation.get("before") == expected and observation.get("after") == expected,
           expected=expected, observation=observation)
    return current, observation


def reading_visibility(selector, label, line_of, require_readable=True):
    """Retain real native reading pixels and reject a solid background as a glyph."""
    current, paint = reading_paint_barrier(selector, label)
    line = wait(lambda: line_of(current["preedit"], dict(start=0, end=len(current["preedit"]))),
                f"{label}: complete native reading layout")
    path = capture(f"{label}-reading")
    image = Image.open(path).convert("L")
    panels = native_candidates(desktop.windows(), FCITX_PID)
    glyphs = []
    for rect in line["glyphRects"]:
        viewport = line["viewport"]
        outside = (rect["left"] < viewport["left"] or rect["right"] > viewport["right"]
                   or rect["top"] < viewport["top"] or rect["bottom"] > viewport["bottom"])
        covered = any(min(rect["right"], panel["x"] + panel["width"]) > max(rect["left"], panel["x"])
                      and min(rect["bottom"], panel["y"] + panel["height"]) > max(rect["top"], panel["y"])
                      for panel in panels)
        # Exclude the outer fifth, including the native underline, so a border or
        # selection background alone cannot stand in for a kana's actual strokes.
        width, height = rect["right"] - rect["left"], rect["bottom"] - rect["top"]
        box = tuple(round(value) for value in (rect["left"] + width * .2, rect["top"] + height * .2,
                                               rect["right"] - width * .2, rect["bottom"] - height * .2))
        excluded = "outside-viewport" if outside else "native-panel" if covered else None
        low, high = image.crop(box).getextrema() if not excluded else (0, 0)
        glyphs.append(dict(rect=rect, interior=box, excluded=excluded, contrast=high - low))
    verdict = glyph_visibility_verdict(glyphs)
    evidence = dict(screenshot=path.name, preedit=current["preedit"], paint=paint, glyphs=glyphs, verdict=verdict)
    save(f"{label}-reading-visibility", evidence)
    if require_readable:
        record(f"{label}-every-visible-reading-glyph-has-strokes", verdict["ok"], **verdict)
    return evidence


# --- Calibration --------------------------------------------------------------------------

def calibrate():
    tab("reference")
    origin = screen()
    record("device-pixel-ratio-is-one", origin["dpr"] == 1, dpr=origin["dpr"])
    points = []
    for index, (cx, cy) in enumerate([(120, 120), (700, 160), (1200, 520), (300, 640)]):
        commanded = [round(origin["x"] + cx), round(origin["y"] + cy)]
        command("xdotool", "mousemove", str(commanded[0]), str(commanded[1]))
        pointer = wait(lambda: (p if (p := driver.execute_script("return window.__nativeImeProbe.pointer"))
                                and p["trusted"] and abs(p["clientX"] - cx) <= 3 and abs(p["clientY"] - cy) <= 3
                                else None), f"trusted pointer calibration event {index}")
        points.append(dict(commanded=commanded, reported=[origin["x"] + pointer["clientX"], origin["y"] + pointer["clientY"]],
                           screen=[pointer["screenX"], pointer["screenY"]], client=[pointer["clientX"], pointer["clientY"]]))
    verdict = calibration_verdict(points)
    save("calibration", dict(origin=origin, verdict=verdict, points=points))
    record("css-to-screen-calibration", verdict["ok"], **verdict)
    tab("application")
    app_origin = screen()
    record("application-and-reference-share-screen-origin", app_origin == origin, application=app_origin,
           reference=origin)
    return verdict


# --- Application ---------------------------------------------------------------------------

APP_RECEIVER = "textarea.global-textarea"


def app_state():
    return state(APP_RECEIVER)


def app_item():
    return driver.execute_script("""
      const store = window.editorOverlayStore, id = store.getActiveItem();
      const y = window.__YJS_STORE__, project = y?.yjsClient?.getProject();
      let canonical = null;
      const walk = items => { for (const item of items) { if (item.id === id) canonical = item.yMap.get('text')?.toString(); walk(item.items); } };
      if (project) walk(project.items);
      const el = document.querySelector(`.outliner-item[data-item-id="${id}"] .item-text`);
      const cursors = Object.values(store.cursors).filter(c => (c.userId ?? 'local') === 'local')
        .map(c => ({itemId: c.itemId, offset: c.offset, isActive: c.isActive}));
      const selections = Object.values(store.selections).filter(s => (s.userId ?? 'local') === 'local').length;
      return {id, canonical, rendered: el ? el.textContent : null, cursors, selections};
    """)


def app_start_geometry(item_id, prefix):
    """Measure the full text region using one real kana, then cancel without learning."""
    start = utf16_length(prefix)
    before = app_state()["compositions"]
    ime(True)
    type_text("a")
    wait(lambda: when(app_state(), lambda s: s["composing"] and s["preedit"] == "あ"
                      and s["compositions"] == before + 1), "start probe: one-kana inline preedit")
    line = wait(lambda: app_line(item_id, start, 1), "start probe: composing glyph rendered inline")
    key("Escape")
    wait(lambda: when(app_state(), lambda s: not s["composing"]), "start probe: preedit cancelled")
    wait(lambda: app_item()["canonical"] == prefix, "start probe: item text restored")
    ime(False)
    wait(lambda: not native_candidates(desktop.windows(), FCITX_PID), "start probe: native panel closes")
    glyph, region, origin = line["rects"][0], line["region"], screen()
    record("start-probe-glyph-measured", glyph["bottom"] > glyph["top"], glyph=glyph)
    return dict(left=region["left"] - origin["x"], top=region["top"] - origin["y"],
                width=region["right"] - region["left"], font=line["font"], prefix=prefix,
                glyphLeft=glyph["left"] - origin["x"], glyphWidth=glyph["right"] - glyph["left"])


def font_key(font):
    return json.dumps(font, sort_keys=True)


def app_line(item_id, start, length, segment=None):
    """Read the intended composing layout; the production input is never repositioned."""
    return driver.execute_script("""
      const [id, start, length, observed] = arguments;
      const el = document.querySelector('.outliner-item[data-item-id="' + id + '"] .item-text');
      const segment = observed || {start: 0, end: [...el.textContent.slice(start, start + length)].length};
      return window.__nativeImeLayout.measure(el, start, length, segment);
    """, item_id, start, length, segment)


def reference_line(preedit, segment=None):
    """Measure the ordinary textarea's whole value with the same native wrapping rules."""
    return driver.execute_script("""
      const [preedit, observed] = arguments;
      const ta = document.getElementById('reference'), mirror = document.getElementById('measure');
      const box = ta.getBoundingClientRect(), layout = window.__nativeImeLayout;
      Object.assign(mirror.style, layout.typography(ta),
        {left: box.left + 'px', top: box.top + 'px', width: box.width + 'px'});
      mirror.textContent = ta.value;
      const start = (ta.dataset.prefix || '').length;
      return layout.measure(mirror, start, preedit.length,
        observed || {start: 0, end: [...preedit].length}, box);
    """, preedit, segment)


def place_reference(start, prefix=""):
    driver.execute_script("""
      const [geometry, prefix] = arguments, ta = document.getElementById('reference');
      ta.dataset.prefix = prefix;
      ta.value = prefix;
      Object.assign(ta.style, geometry.font, {left: geometry.left + 'px', top: geometry.top + 'px',
        width: geometry.width + 'px', height: (parseFloat(geometry.font.lineHeight) * 6) + 'px'});
    """, start, prefix)


# --- Native composition -------------------------------------------------------------------

def native_raw():
    try:
        return json.loads(Path(os.environ["IME_SELECTION_FILE"]).read_text())
    except (OSError, ValueError):
        return {}


def native_selection(after=0):
    return wait(lambda: selection(native_raw(), FCITX_PID, after), "fresh native highlighted candidate")


def panel_snapshot(selector, label, composition, baseline, previous=None, timeout=15):
    trace = {}
    try:
        sample = observe(lambda: (desktop.windows(), state(selector), native_raw()),
                         FCITX_PID, composition, baseline, trace, previous, timeout)
    finally:
        save(f"{label}-lifecycle", trace)
    panel = sample["panel"]
    path = capture(label)
    region = crop(path, dict(left=panel["x"], top=panel["y"], right=panel["x"] + panel["width"],
                             bottom=panel["y"] + panel["height"]), f"{label}-panel-{panel['id']}")
    record(f"{label}-panel-renders-candidates", len(region.getcolors(region.width * region.height) or []) > 8)
    save(label, dict(windows=sample["windows"], state=sample["state"], panel=panel, native=sample["raw"]))
    return sample, path


def conversion(selector, label, composition, reading, after, deadline):
    # Space converts the reading, then Space opens the list. Do not send
    # the second key until the daemon has flushed the first transition.
    trace = dict(composition=composition, baseline=after, outcome="missing-reading")
    try:
        raw = wait(lambda: when(native_raw(), lambda n: n.get("sequence", 0) > after
                   and "".join(p["text"] for p in n["pieces"]) == reading), "native reading", deadline - time.monotonic())
        trace.update(reading_sequence=raw["sequence"], outcome="invalid-reading")
        validate_context(raw, FCITX_PID, raw["context"])
        current = state(selector)
        record(f"{label}-focused-reading", current["composing"] and current["focused"]
               and current["compositions"] == composition and current["preedit"] == reading)
        trace["outcome"] = "missing-conversion"
        key("space")
        converted = wait(lambda: when(native_raw(), lambda n: n.get("sequence", 0) > raw["sequence"]),
                         "first conversion flush", deadline - time.monotonic())
        trace.update(conversion_sequence=converted["sequence"], outcome="invalid-conversion")
        validate_context(converted, FCITX_PID, raw["context"])
        trace["outcome"] = "converted"
        return converted
    finally:
        save(f"{label}-conversion-lifecycle", trace)


def stage(env, selector, label, line_of, composition, after, prefix="", validate_visibility=True):
    """Convert, open the native panel, change its selection and sample placement."""
    reading = state(selector)["preedit"]
    deadline = time.monotonic() + 15
    converted = conversion(selector, label, composition, reading, after, deadline)
    key("space")
    opened, _ = panel_snapshot(selector, f"{label}-open", composition, converted,
                               timeout=deadline - time.monotonic())
    first_panel, first = opened["panel"], opened["native"]
    key("Down")
    changed, path = panel_snapshot(selector, f"{label}-selected", composition, first, opened)
    panel, native, selected = changed["panel"], changed["native"], changed["state"]
    save(f"{label}-selection", dict(before=first, after=native, browser=selected))
    record(f"{label}-same-native-panel", panel["id"] == first_panel["id"], before=first_panel["id"], after=panel["id"])
    record(f"{label}-native-selection-highlight-changed", selection_changed(first, native), before=first, after=native)
    record(f"{label}-native-selection-matches-preedit", matches_preedit(native, selected["preedit"]), native=native,
           preedit=selected["preedit"])
    record(f"{label}-one-ongoing-composition", selected["composing"], compositions=selected["compositions"])
    record(f"{label}-native-input-soft-wraps", selected["wrap"] == "soft", wrap=selected["wrap"])
    record(f"{label}-native-value-matches-preedit", selected["value"] == prefix + selected["preedit"],
           value=selected["value"], prefix=prefix, preedit=selected["preedit"])
    line = wait(lambda: line_of(selected["preedit"], native["segment"]), f"{label}: selected native layout")
    visible = sum(ink(Image.open(path).crop(tuple(round(v) for v in (r["left"], r["top"], r["right"], r["bottom"]))))
                  for r in line["rects"])
    if validate_visibility:
        record(f"{label}-composing-text-visible-inline", visible >= 20, dark_pixels=visible)
    receiver = driver.execute_script(
        "const r=document.querySelector(arguments[0]).getBoundingClientRect();"
        "return {left:mozInnerScreenX+r.left,top:mozInnerScreenY+r.top,right:mozInnerScreenX+r.right,"
        "bottom:mozInnerScreenY+r.bottom}", selector)
    return dict(env=env, receiver_rect=receiver, text=selected["preedit"], reading=reading, prefix=prefix,
                keys=["space", "space", "Down"], before_selection=first, selection=native, font=font_key(line["font"]),
                glyph_left=line["rects"][0]["left"], line_rects=line["rects"], panel=panel,
                segment_rects=line["segmentRects"], region=line["region"], viewport=line["viewport"],
                screenshot=path.name, compositions=selected["compositions"], document_width=selected["documentWidth"])


def compose(env, selector, label, line_of, end, prefix, validate_visibility=True):
    """One composition: short -> long -> shrunk, sampling at each stage, then end it."""
    before = state(selector)
    # The editor receiver is transient and may already be cleared after typing.
    # Compare the actual document prefix with the normal textarea's value.
    actual_prefix = app_item()["canonical"] if env == "application" else before["value"]
    record(f"{label}-authoritative-prefix", actual_prefix == prefix,
           actual=actual_prefix, expected=prefix)
    record(f"{label}-receiver-focused", before["focused"] and not before["composing"], state=before)
    ime(True)
    wait(lambda: not native_candidates(desktop.windows(), FCITX_PID), f"{label}: previous panel closed")
    samples, kana = [], 0
    for index, (name, typed, backspaces) in enumerate(STAGES):
        sequence = native_raw().get("sequence", 0)
        type_text(typed)
        for _ in range(backspaces):
            key("BackSpace")
        # Mozc hiragana mode reads each OS "a" keystroke as あ.
        kana += len(typed) - backspaces
        expected = (before["compositions"] + 1)
        wait(lambda: (s := state(selector))["composing"] and s["compositions"] == expected
             and s["preedit"] == "あ" * kana, f"{label}-{name}: trusted Japanese preedit in one ongoing composition")
        visibility = reading_visibility(selector, f"{label}-{name}", line_of, validate_visibility)
        sample = stage(env, selector, f"{label}-{name}", line_of, expected, sequence, actual_prefix, validate_visibility)
        if samples:
            record(f"{label}-{name}-same-native-context",
                   sample["selection"]["context"] == samples[0]["selection"]["context"])
        sample["reading_visibility"] = visibility["verdict"]
        sample["reading_screenshot"] = visibility["screenshot"]
        samples.append(sample)
        if index < len(STAGES) - 1:
            key("Escape")  # Mozc: leave conversion; the same composition continues as its reading.
            wait(lambda: (s := state(selector))["composing"] and s["preedit"] == samples[-1]["reading"],
                 f"{label}-{name}: conversion returns to the ongoing reading")
    lengths = [len(s["reading"]) for s in samples]
    if len(samples) == 3:
        record(f"{label}-composition-grows-then-shrinks", lengths[0] < lengths[1] and lengths[2] < lengths[1],
               reading_lengths=lengths)
    native = samples[-1]["selection"]
    selected = native["expected"]
    if end == "confirm":
        key("Return")
    else:
        key("Escape")
        key("Escape")
    after = wait(lambda: when(state(selector), lambda s: not s["composing"]), f"{label}: composition ends")
    record(f"{label}-exactly-one-composition", after["compositions"] == before["compositions"] + 1,
           before=before["compositions"], after=after["compositions"])
    end_event = driver.execute_script("return window.__nativeImeProbe.events.filter(e => e.type === 'compositionend').at(-1)")
    record(f"{label}-trusted-native-end", end_event and end_event["trusted"]
           and (matches_commit(native, end_event["data"]) if end == "confirm" else end_event["data"] == ""),
           event=end_event, native=native)
    wait(lambda: not native_candidates(desktop.windows(), FCITX_PID), f"{label}: native panel closes")
    for _ in range(5):  # Bounded interval, not one lucky sample.
        record(f"{label}-native-panel-stays-closed", not native_candidates(desktop.windows(), FCITX_PID))
        time.sleep(.1)
    capture(f"{label}-ended")
    return samples, selected, after


def selection_controls(results, selector, native, panel, label):
    """Live redraw and mutations of live observations, with native evidence held fixed.

    Like the Windows document controls, corrupt one measured browser field at a
    time. No fabricated panel or replacement candidate can become the oracle.
    """
    before = capture(f"{label}-before-redraw")
    window = desktop.display.create_resource_object("window", panel["id"])
    # The old pixel/size rule would accept this as a selection change. Resize
    # the real panel and expose it, while leaving the native candidate untouched.
    try:
        window.configure(width=panel["width"] + 3)
        window.clear_area(exposures=True)
        desktop.display.sync()
        time.sleep(.2)
        width = window.get_geometry().width
        record(f"{label}-redraw-changes-panel-size", width == panel["width"] + 3,
               before=panel["width"], after=width)
        after = native_selection()
        capture(f"{label}-after-redraw")
    finally:
        window.configure(width=panel["width"])
        desktop.display.sync()
    record(f"{label}-panel-size-restored", window.get_geometry().width == panel["width"])
    unchanged = (native["text"], native["cursor"], native["segment"], native["context"]) == \
                (after["text"], after["cursor"], after["segment"], after["context"])
    record(f"{label}-redraw-preserves-selection", unchanged, before=native, after=after)
    rejected = not selection_changed(native, after)
    record(f"{label}-redraw-is-not-selection-change", rejected)
    results.append(dict(name="control-redraw-without-selection-change", failed=["native-selection-changed"],
                        rejected=rejected, before=native, after=after, screenshot=before.name,
                        old_pixel_or_size_rule_would_accept=True, original_width=panel["width"], redraw_width=width))
    actual = state(selector)["preedit"]
    record(f"{label}-live-preedit-matches-native", matches_preedit(native, actual), preedit=actual, native=native)
    corrupted = actual + "誤"
    rejected = not matches_preedit(native, corrupted)
    record(f"{label}-wrong-preedit-rejected", rejected)
    results.append(dict(name="control-native-selection-preedit-mismatch", failed=["native-selection-matches-preedit"],
                        rejected=rejected, native=native, actual=actual, corrupted=corrupted))


def commit_control(results, native, committed, label):
    record(f"{label}-live-commit-matches-native", matches_commit(native, committed), native=native, committed=committed)
    corrupted = committed + "誤"
    rejected = not matches_commit(native, corrupted)
    record(f"{label}-wrong-commit-rejected", rejected)
    results.append(dict(name="control-native-selection-commit-mismatch", failed=["native-selection-matches-commit"],
                        rejected=rejected, native=native, actual=committed, corrupted=corrupted))


def panel_controls(results, sample, closed):
    """Replay measured X11 snapshots against the same live focused selection."""
    current, raw = state("#reference"), native_raw()
    baseline = sample["before_selection"]
    composition = sample["compositions"]
    visible = desktop.windows()
    spoof = desktop.spoofed_candidate(FCITX_PID)
    try:
        both = desktop.windows()
        foreign = [w for w in both if w["id"] == spoof.id]
    finally:
        spoof.destroy()
        desktop.display.sync()

    for reason, windows, floor in (("absent", closed, baseline), ("stale", visible, raw),
                                   ("foreign", foreign, baseline), ("ambiguous", both, baseline)):
        trace = {}
        try:
            observe(lambda: (windows, current, raw), FCITX_PID, composition, floor, trace, timeout=.15)
        except PanelFailure as error:
            rejected = str(error) == reason
        else:
            rejected = False
        save(f"control-{reason}-lifecycle", trace)
        record(f"control-{reason}-rejected", rejected, trace=trace)
        results.append(dict(name=f"control-{reason}", rejected=rejected, trace=trace))

    frames = iter([closed, visible])
    trace = {}
    try:
        delayed = observe(lambda: (next(frames), current, raw), FCITX_PID, composition, baseline, trace)
    finally:
        save("control-delayed-lifecycle", trace)
    record("control-delayed-selection-observed", trace["attempts"] == 2
           and not selection_changed(sample["selection"], delayed["native"])
           and delayed["native"]["text"] == sample["selection"]["text"] and delayed["panel"]["id"] == sample["panel"]["id"])
    results.append(dict(name="control-delayed", trace=trace))


def native_selection_controls(results):
    tab("reference")
    driver.execute_script("const ta=document.getElementById('reference');ta.value='';ta.dataset.prefix=''")
    rect = driver.execute_script("const r=document.getElementById('reference').getBoundingClientRect();"
                                 "return [mozInnerScreenX+r.left+20,mozInnerScreenY+r.top+r.height/2]")
    ime(False)
    os_click(*rect)
    wait(lambda: state("#reference")["focused"], "selection controls: reference focused")
    ime(True)
    closed = wait(lambda: when(desktop.windows(), lambda ws: not native_candidates(ws, FCITX_PID)),
                  "selection controls: panel closed before typing")
    composition = state("#reference")["compositions"] + 1
    sequence = native_raw().get("sequence", 0)
    type_text("aaaaa")
    wait(lambda: state("#reference")["preedit"] == "あ" * 5, "selection controls: native reading")
    reading = reading_visibility("#reference", "selection-controls", reference_line)
    corrupted = [dict(glyph) for glyph in reading["glyphs"]]
    next(glyph for glyph in corrupted if not glyph["excluded"])["contrast"] = 0
    rejected = not glyph_visibility_verdict(corrupted)["ok"]
    record("selection-controls-hidden-reading-glyph-rejected", rejected)
    results.append(dict(name="control-unreadable-native-glyph", rejected=rejected,
                        failed=["every-visible-reading-glyph-has-strokes"], actual=reading, corrupted=corrupted))
    sample = stage("reference", "#reference", "selection-controls", reference_line, composition, sequence)
    native = sample["selection"]
    panel_controls(results, sample, closed)
    selection_controls(results, "#reference", native, sample["panel"], "selection-controls")
    key("Return")
    after = wait(lambda: when(state("#reference"), lambda s: not s["composing"]), "selection controls: committed")
    event = driver.execute_script("return window.__nativeImeProbe.events.filter(e=>e.type==='compositionend').at(-1)")
    record("selection-controls-trusted-commit", event and event["trusted"])
    commit_control(results, native, event["data"], "selection-controls")
    record("selection-controls-reference-value", matches_commit(native, after["value"]), value=after["value"])
    ime(False)


def reference_run(label, start, keys_end="cancel", prefix=""):
    tab("reference")
    place_reference(start, prefix)
    rect = driver.execute_script("const r=document.getElementById('reference').getBoundingClientRect();"
                                 "return [mozInnerScreenX+r.left+Math.min(20,r.width/2), mozInnerScreenY+r.top+10]")
    ime(False)
    os_click(*rect)
    wait(lambda: state("#reference")["focused"], f"{label}: OS click focuses the reference textarea")
    key("End")
    record(f"{label}-reference-starts-after-prefix",
           state("#reference")["selectionStart"] == utf16_length(prefix), prefix=prefix)
    samples, _, after = compose("reference", "#reference", label, reference_line, keys_end, prefix)
    record(f"{label}-reference-cancel-restores-prefix", after["value"] == prefix, value=after["value"], prefix=prefix)
    return samples


def application_run(label, prefix, end, matched, mutation=None, expect_failure=None):
    tab("application")
    current = refocus_application(label, prefix)
    record(f"{label}-production-receiver", current["className"].split()[0] == "global-textarea",
           className=current["className"])
    item = app_item()
    if mutation:
        driver.execute_script(
            "const s=document.createElement('style');s.id=arguments[0];s.textContent=arguments[1];document.head.append(s);",
            NEGATIVE_STYLE_ID, mutation)
    try:
        start = utf16_length(prefix)
        samples, selected, after = compose("application", APP_RECEIVER, label,
                                           lambda preedit, segment: app_line(item["id"], start, utf16_length(preedit), segment),
                                           end, prefix, validate_visibility=expect_failure is None)
    finally:
        if mutation:
            driver.execute_script("document.getElementById(arguments[0])?.remove()", NEGATIVE_STYLE_ID)
            record(f"{label}-negative-mutation-removed",
                   not driver.execute_script("return !!document.getElementById(arguments[0])", NEGATIVE_STYLE_ID))
    verdicts = []
    for app_sample, reference_sample in zip(samples, matched):
        screen_height = desktop.root.get_geometry().height
        verdict = placement_verdict(app_sample, reference_sample, screen_height)
        verdicts.append(dict(application=app_sample, reference=reference_sample, screen_height=screen_height,
                             verdict=verdict))
    outcome = app_item()
    expected_text = prefix + (selected if end == "confirm" else "")
    result = dict(label=label, item=item, outcome=outcome, selected=selected, expected_text=expected_text,
                  samples=verdicts, final_state=after)
    if expect_failure is None:
        record(f"{label}-canonical-and-rendered-text", outcome["canonical"] == expected_text
               and outcome["rendered"] == expected_text, canonical=outcome["canonical"],
               rendered=outcome["rendered"], expected=expected_text)
        record(f"{label}-caret-after-result", outcome["cursors"] == [dict(itemId=item["id"],
               offset=utf16_length(expected_text), isActive=True)] and outcome["selections"] == 0,
               cursors=outcome["cursors"], selections=outcome["selections"])
        record(f"{label}-receiver-still-production", after["className"].split()[0] == "global-textarea"
               and after["focused"], state=after)
        record(f"{label}-document-width-does-not-grow",
               max([after["documentWidth"]] + [sample["document_width"] for sample in samples])
               <= current["documentWidth"] + HORIZONTAL_TOLERANCE_PX,
               before=current["documentWidth"], after=after["documentWidth"],
               composing=[sample["document_width"] for sample in samples])
        for sample in samples:
            record(f"{label}-full-item-native-width",
                   abs((sample["receiver_rect"]["right"] - sample["receiver_rect"]["left"])
                       - (sample["region"]["right"] - sample["region"]["left"])) <= HORIZONTAL_TOLERANCE_PX,
                   receiver=sample["receiver_rect"], region=sample["region"])
    incomparable = False
    for entry in verdicts:
        failures = failed_checks(entry["verdict"])
        incomparable |= "matched-reference-native-selection" in failures
        allowed = ["matched-reference-native-selection"] + (expect_failure or [])
        other = [f for f in failures if f not in allowed]
        record(f"{label}-placement-checks-before-reference-match", not other, failed=other)
    if incomparable:
        save(f"{label}-unmatched-reference", result)
        raise ReferenceMismatch(result)
    if expect_failure is None:
        for index, entry in enumerate(verdicts):
            record(f"{label}-{STAGES[index][0]}-placement", entry["verdict"]["ok"],
                   failed=failed_checks(entry["verdict"]), displacement_px=entry["verdict"]["displacement_px"],
                   vertical_displacement_px=entry["verdict"]["vertical_displacement_px"],
                   covered=entry["verdict"]["covered"],
                   checks=[c for c in entry["verdict"]["checks"] if not c["passed"]],
                   application_receiver=entry["application"]["receiver_rect"],
                   reference_receiver=entry["reference"]["receiver_rect"])
    return result


def refocus_application(label, prefix):
    """Return input focus to the production receiver after the reference tab was used.

    Firefox may not hand document focus back to the editor when its tab is re-selected. In
    that case an ordinary OS click on the item, just after its existing text, restores it;
    the logical caret must then be exactly where the baseline left it.
    """
    try:
        return wait(lambda: when(app_state(), lambda s: s["focused"]), "focus returns with the tab", 3)
    except Failed:
        pass
    item = app_item()
    target = item["id"] or last_item["id"]
    point = driver.execute_script("""
      const el = document.querySelector(`.outliner-item[data-item-id="${arguments[0]}"] .item-text`);
      const range = document.createRange(); range.selectNodeContents(el);
      const text = range.getBoundingClientRect(), box = el.getBoundingClientRect();
      const x = el.textContent.length ? text.right + 2 : box.left + 4;
      const origin = window.__nativeImeProbe.origin;
      return [(origin?.x ?? mozInnerScreenX) + x, (origin?.y ?? mozInnerScreenY) + box.top + box.height / 2];
    """, target)
    os_click(*point)
    current = wait(lambda: when(app_state(), lambda s: s["focused"]),
                   f"{label}: OS click returns focus to the production receiver")
    if prefix is not None:
        after = app_item()
        record(f"{label}-refocus-keeps-baseline-caret", after["cursors"] == item["cursors"]
               and after["cursors"][0]["offset"] == utf16_length(prefix), before=item["cursors"], after=after["cursors"])
    return current


def new_app_item(label, prefix):
    tab("application")
    ime(False)
    refocus_application(f"{label}-new-item", None)
    key("End")
    key("Return")
    wait(lambda: (s := app_item())["canonical"] == "" and s["rendered"] == "" and app_state()["value"] == "",
         f"{label}: ordinary Enter creates an empty item")
    if prefix is None:
        prefix = driver.execute_script("""
          const id = arguments[0], el = document.querySelector('.outliner-item[data-item-id="' + id + '"] .item-text');
          const style = getComputedStyle(el), canvas = document.createElement('canvas'), context = canvas.getContext('2d');
          context.font = style.font;
          const available = el.getBoundingClientRect().width, kana = context.measureText('あ').width;
          const count = Math.floor((available - 1.5 * kana) / context.measureText('x').width);
          if (count < 1) throw Error('The real test window leaves no usable outline text region');
          return 'x'.repeat(count);
        """, app_item()["id"])
    type_text(prefix)
    wait(lambda: app_item()["canonical"] == prefix, f"{label}: ordinary typing writes the existing text")
    item = app_item()
    last_item["id"] = item["id"]
    record(f"{label}-baseline-caret", item["cursors"] == [dict(itemId=item["id"], offset=utf16_length(prefix),
                                                                isActive=True)], cursors=item["cursors"])
    park_pointer(f"{label}-baseline")
    return app_start_geometry(item["id"], prefix)


def matched_pair(label, prefix, end, mutation=None, expect_failure=None):
    attempts = []
    edge = prefix is None
    # A deliberately displaced receiver must remain inside the browser viewport.
    # Otherwise Firefox scrolls the page to it and invalidates the matched screen geometry.
    driver.set_window_rect(x=40, y=40, width=640 if edge else 1450, height=1100 if mutation else 880)
    for attempt in range(1, 4):
        trial = f"{label}-attempt-{attempt}"
        start = new_app_item(trial, prefix)
        actual_prefix = start["prefix"]
        if mutation:
            viewport_height = driver.execute_script("return innerHeight")
            displaced_bottom = start["top"] + float(start["font"]["lineHeight"].removesuffix("px")) + 60
            record(f"{trial}-displaced-input-has-viewport-room",
                   displaced_bottom + 80 <= viewport_height,
                   displaced_bottom=displaced_bottom, viewport_height=viewport_height, margin=80)
        if edge:
            remaining = start["left"] + start["width"] - start["glyphLeft"]
            record(f"{trial}-starts-with-one-to-two-glyph-widths",
                   start["glyphWidth"] - HORIZONTAL_TOLERANCE_PX <= remaining
                   <= 2 * start["glyphWidth"] + HORIZONTAL_TOLERANCE_PX,
                   remaining=remaining, glyph_width=start["glyphWidth"], region_width=start["width"])
        reference = reference_run(f"{trial}-reference", start, prefix=actual_prefix)
        try:
            result = application_run(f"{trial}-application", actual_prefix, end, reference, mutation, expect_failure)
        except ReferenceMismatch as mismatch:
            attempts.append(mismatch.result)
            logger.warning("RETRY {}: incomparable native selection (attempt {}/3)", label, attempt)
            continue
        result["label"] = f"{label}-application"
        if edge:
            counts = [len(sample["application"]["line_rects"]) for sample in result["samples"]]
            record(f"{label}-native-composition-actually-wraps", len(counts) == 3 and counts[1] >= 2,
                   line_counts=counts)
            result["wrapped"] = dict(verified=True, line_counts=counts, remaining_width=remaining)
        result["unmatched_attempts"] = attempts
        record(f"{label}-native-reference-matched", True, attempts=attempt)
        return result
    record(f"{label}-native-reference-matched", False, attempts=len(attempts),
           evidence=[f"{label}-attempt-{i}-application-unmatched-reference.json" for i in range(1, 4)])


# --- Scenarios -----------------------------------------------------------------------------

def enter_application(calibrate_page=screen):
    tab("application")
    driver.get(APP_URL)
    driver.execute_script((HERE / "probe.js").read_text())
    driver.execute_script((HERE / "layout.js").read_text())
    items = wait(lambda: (f if len(f := driver.find_elements(By.CSS_SELECTOR, ".outliner-item .item-content")) >= 2
                          else None), "ordinary editor items", 120)
    origin = calibrate_page()
    rect = driver.execute_script("const r=arguments[0].getBoundingClientRect();"
                                 "return [arguments[1].x+r.left+r.width/2, arguments[1].y+r.top+r.height/2]", items[1], origin)
    os_click(*rect)
    wait(lambda: app_state()["focused"], "OS click focuses the app-created production receiver")
    last_item["id"] = app_item()["id"]
    record("production-receiver-created-by-app", app_state()["className"].split()[0] == "global-textarea")


def negative_identity_controls(results):
    """Missing panel and a foreign window presented as the panel must be rejected live."""
    label = "control-missing-and-foreign"
    new_app_item(label, "latin")
    wait(lambda: not app_state()["composing"] and not native_candidates(desktop.windows(), FCITX_PID),
         f"{label}: Latin input leaves no composition and no native panel")
    current = app_state()
    windows = desktop.windows()
    record(f"{label}-latin-has-no-composition", not current["composing"] and not native_candidates(windows, FCITX_PID),
           state=current)
    rejections = []
    for name, observed, composing, focused in [("missing-with-forced-active-flags", windows, True, True),
                                                ("inactive-composition", windows, False, True)]:
        try:
            require_native_candidate(observed, FCITX_PID, composing, focused)
        except AssertionError as error:
            rejections.append(dict(control=name, rejected=True, reason=str(error)))
        else:
            rejections.append(dict(control=name, rejected=False))
    foreign = desktop.spoofed_candidate(FCITX_PID)
    try:
        windows = desktop.windows()
        spoof = next(w for w in windows if w["id"] == foreign.id)
        capture(f"{label}-foreign-window")
        try:
            require_native_candidate(windows, FCITX_PID, True, True)
        except AssertionError as error:
            rejections.append(dict(control="foreign-window-with-copied-properties-and-pid", rejected=True,
                                   reason=str(error), window=spoof))
        else:
            rejections.append(dict(control="foreign-window-with-copied-properties-and-pid", rejected=False, window=spoof))
    finally:
        foreign.destroy()
        desktop.display.sync()
    results.append(dict(name=label, kind="identity", rejections=rejections))
    for entry in rejections:
        record(f"{label}-{entry['control']}-rejected", entry["rejected"], **entry)


def placement_control(results, name, mutation, expected_check, magnitude):
    global STAGES
    saved = STAGES
    STAGES = saved[:1]  # The short stage isolates one deliberate placement defect.
    try:
        result = matched_pair(name, "", "cancel", mutation=mutation, expect_failure=expected_check)
    finally:
        STAGES = saved
    verdict = result["samples"][0]["verdict"]
    failures = failed_checks(verdict)
    defect = magnitude(verdict)
    results.append(dict(name=name, kind="placement", mutation=mutation, expected=expected_check,
                        failed=failures, defect_px=defect, result=result))
    record(f"{name}-rejected-for-expected-reasons-only", failures == expected_check, failed=failures)
    tolerance = HORIZONTAL_TOLERANCE_PX
    record(f"{name}-defect-outside-tolerance", defect > tolerance, defect_px=defect, tolerance_px=tolerance)


def run():
    global driver, desktop
    OUT.mkdir(parents=True, exist_ok=True)
    desktop = NativeDesktop()
    options = Options()
    options.binary_location = os.environ.get("IME_FIREFOX_BINARY", "/usr/bin/firefox")
    options.set_preference("layout.css.devPixelsPerPx", "1.0")
    options.set_preference("intl.locale.requested", "ja")
    options.set_preference("browser.shell.checkDefaultBrowser", False)
    driver = webdriver.Firefox(options=options, service=Service(GECKODRIVER,
                                                                 log_output=str(OUT / "geckodriver.log")))
    # Fixed browser geometry for every matched pair: a 1600x1600 desktop leaves room for the
    # 424px native list below the composing line, so desktop-edge relocation cannot occur.
    driver.set_window_rect(x=40, y=40, width=1450, height=880)
    handles["application"] = driver.current_window_handle
    driver.switch_to.new_window("tab")
    handles["reference"] = driver.current_window_handle
    driver.get(REFERENCE_URL)
    calibration = calibrate()
    enter_application()
    scenarios, controls, errors = [], [], []
    for label, prefix, end in RUNS:
        isolated(errors, label, lambda: scenarios.append(matched_pair(label, prefix, end)))
    isolated(errors, "control-native-selection", lambda: native_selection_controls(controls))
    isolated(errors, "control-missing-and-foreign", lambda: negative_identity_controls(controls))
    # Deliberately defective proxy placements, confined to these runs: the textarea moves by
    # a fixed 60px to the right, or up by 1.25 of its own (item-matched) font size.
    isolated(errors, "control-horizontal", lambda: placement_control(
        controls, "control-horizontal-displacement-without-overlap",
        "textarea.global-textarea{margin-left:60px!important}",
        ["no-additional-horizontal-displacement"], lambda verdict: abs(verdict["displacement_px"])))
    isolated(errors, "control-vertical", lambda: placement_control(
        controls, "control-vertical-displacement-without-overlap",
        "textarea.global-textarea{margin-top:60px!important}",
        ["no-additional-vertical-displacement"], lambda verdict: abs(verdict["vertical_displacement_px"])))
    isolated(errors, "control-overlap", lambda: placement_control(
        controls, "control-overlap-without-horizontal-displacement",
        "textarea.global-textarea{margin-top:-1.25em!important}",
        ["application-panel-does-not-cover-composing-line", "no-additional-vertical-displacement"],
        lambda verdict: min(verdict["covered"]["width"], verdict["covered"]["height"])))
    return dict(calibration=calibration, scenarios=scenarios, negative_controls=controls, scenario_errors=errors)


def isolated(errors, name, action):
    """Run one scenario; record its failure and restore a neutral input state for the next."""
    try:
        action()
    except Exception:
        errors.append(dict(scenario=name, error=traceback.format_exc()))
        assertions.append(dict(name=f"{name}-completed", passed=False))
        logger.error("SCENARIO FAILED {}\n{}", name, traceback.format_exc()[-3000:])
        try:
            capture(f"{name}-failure")
            for selector in ("#reference", APP_RECEIVER):
                if driver.execute_script("return !!document.querySelector(arguments[0])", selector):
                    for _ in range(3):
                        if not state(selector)["composing"]:
                            break
                        key("Escape")
            ime(False)
            tab("application")
            driver.execute_script("document.getElementById(arguments[0])?.remove()", NEGATIVE_STYLE_ID)
            refocus_application(f"{name}-recovery", None)
        except Exception:
            errors.append(dict(scenario=f"{name}-recovery", error=traceback.format_exc()))


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    payload, failure = {}, None
    try:
        payload = run()
    except Exception:
        failure = traceback.format_exc()
        (OUT / "failure.txt").write_text(failure)
        logger.error("{}", failure)
        try:
            capture("failure")
        except Exception:
            pass
    finally:
        identity_path = OUT / "application-identity.json"
        identity = json.loads(identity_path.read_text()) if identity_path.exists() else None
        passed = failure is None and bool(assertions) and all(a["passed"] for a in assertions) \
            and bool(identity and identity.get("verified"))
        save("results", dict(
            status="PASSED" if passed else "FAILED",
            failure=failure,
            application=identity,
            harness=dict(sha=subprocess.check_output(["git", "-C", str(HERE), "rev-parse", "HEAD"], text=True).strip(),
                         path=str(HERE.relative_to(ROOT))),
            run=dict(url=os.environ.get("IME_RUN_URL"), github_hosted=os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"),
            tolerances=dict(horizontal_px=HORIZONTAL_TOLERANCE_PX, vertical_px=VERTICAL_TOLERANCE_PX,
                            overlap_px=OVERLAP_TOLERANCE_PX,
                            calibration_px=CALIBRATION_LIMIT_PX, room_below_margin_px=ROOM_BELOW_MARGIN_PX),
            assertions=assertions,
            **payload))
        save("commands", log)
        if driver:
            driver.quit()
    raise SystemExit(0 if passed else 1)


if __name__ == "__main__":
    main()
