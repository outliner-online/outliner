"""First Mozc prediction, before conversion or any further input."""
import os
import shutil
import sys
import time
from Xlib import X
from verdict import PROBES, prediction_checks, prediction_identity, prediction_limits
import regression as r


calibration = {}


def calibrate():
    points = []
    for x, y in PROBES:
        r.command("xdotool", "mousemove", str(x), str(y))
        p = r.wait(lambda: r.when(r.driver.execute_script("return window.__nativeImeProbe.pointer"),
                   lambda v: v and v["trusted"] and [v["screenX"], v["screenY"]] == [x, y]), "trusted pointer")
        if not points:
            origin = dict(x=x-p["clientX"], y=y-p["clientY"])
        points.append(dict(commanded=[x, y], reported=[origin["x"]+p["clientX"], origin["y"]+p["clientY"]]))
    r.record("screen-origin", r.calibration_verdict(points)["ok"] and
             r.driver.execute_script("window.__nativeImeProbe.origin=arguments[0]; return devicePixelRatio", origin) == 1,
             points=points)
    calibration["reference" if not calibration else "application"] = points
    r.park_pointer("calibration")
    return origin


def launch(browser):
    if browser == "chrome":
        options = r.webdriver.ChromeOptions()
        options.binary_location = os.environ.get("IME_CHROME_BINARY", "/usr/bin/google-chrome")
        options.add_argument("--ozone-platform=x11")
        options.add_argument("--gtk-version=3")
        if os.environ.get("IME_CONTAINER_CHROME") == "1":
            # The job container supplies process isolation. Chrome cannot set up its
            # nested sandbox under the GitHub Actions Docker seccomp policy.
            options.add_argument("--no-sandbox")
        service = r.webdriver.ChromeService(os.environ.get("CHROMEDRIVER") or shutil.which("chromedriver"))
        r.driver = r.webdriver.Chrome(options=options, service=service)
    else:
        options = r.Options()
        options.binary_location = os.environ.get("IME_FIREFOX_BINARY", "/usr/bin/firefox")
        options.set_preference("layout.css.devPixelsPerPx", "1.0")
        options.set_preference("intl.locale.requested", "ja")
        r.driver = r.webdriver.Firefox(options=options, service=r.Service(r.GECKODRIVER))
    r.driver.set_window_rect(x=40, y=40, width=1450, height=880)


def start_browser(browser):
    launch(browser)
    r.handles["application"] = r.driver.current_window_handle
    r.driver.switch_to.new_window("tab")
    r.handles["reference"] = r.driver.current_window_handle
    r.driver.get(r.REFERENCE_URL)
    r.tab("reference")
    origin = calibrate()
    r.enter_application(calibrate)
    r.record("matched-origin", origin == r.driver.execute_script("return window.__nativeImeProbe.origin"))
    return origin


def geometry(selector):
    return r.driver.execute_script("""
      const el = document.querySelector(arguments[0]), l = window.__nativeImeLayout;
      const b = el.getBoundingClientRect();
      return {left:b.left, top:b.top, width:b.width, height:b.height, font:l.typography(el)};
    """, selector)


def prediction_sample(selector, window):
    # No conversion selection exists yet. Check XRes ownership independently.
    state = r.state(selector)
    panel = r.require_native_candidate(r.desktop.windows(), r.FCITX_PID, state["composing"], state["focused"])
    if panel["id"] != window:
        raise r.Failed("Replaced prediction panel")
    return state, panel, dict(window=window, owner=panel["owner_pid"], native=r.native_raw(),
                              epoch=state["compositions"], focused=state["focused"], composing=state["composing"])


def observe(selector, label, key="a", reading="あ", measure=None):
    r.ime(True)
    before = r.state(selector)
    receiver = geometry(selector)
    r.driver.execute_script("""
      const probe = window.__nativeImeProbe, el = document.querySelector(arguments[0]);
      probe.trace = [];
      probe.listener?.abort();
      probe.listener = new AbortController();
      for (const type of ["focus", "blur", "compositionstart", "compositionupdate",
                          "compositionend", "beforeinput", "input", "keyup"]) {
        el.addEventListener(type, event => probe.trace.push({
          type, trusted:event.isTrusted, time:event.timeStamp, data:event.data,
          focused:document.activeElement === el, selection:[el.selectionStart, el.selectionEnd],
          scroll:[el.scrollLeft, el.scrollTop], wrap:el.wrap
        }), {capture:true, signal:probe.listener.signal});
      }
    """, selector)
    display = r.desktop.display
    r.desktop.root.change_attributes(event_mask=X.SubstructureNotifyMask)
    windows = r.desktop.windows()
    r.record(label+"-ready", before["focused"] and not before["composing"]
             and not r.native_candidates(windows, r.FCITX_PID), before=before)
    while display.pending_events():
        display.next_event()
    mark = len(r.log)
    baseline = r.native_raw()
    r.type_text(key)
    panels = r.wait(lambda: r.native_candidates(r.desktop.windows(), r.FCITX_PID), "first native prediction")
    r.record(label+"-unique", len(panels) == 1, panels=panels)
    first = panels[0]
    started = time.monotonic()
    # Replay the X server's position at MapNotify, including any move followed
    # by a correction before WebDriver or a screenshot could sample the panel.
    xy = next(([w["x"], w["y"]] for w in windows if w["id"] == first["id"]), None)
    mapped = []
    while display.pending_events():
        e = display.next_event()
        if e.window.id != first["id"]:
            continue
        if e.type in (X.CreateNotify, X.ConfigureNotify):
            xy = [e.x, e.y]
        if e.type == X.MapNotify:
            mapped.append(xy)
    r.record(label+"-map", len(mapped) == 1 and mapped[0], mapped=mapped)
    sample = dict(before=baseline, previousEpoch=before["compositions"], pid=r.FCITX_PID,
                  window=first["id"], mapped=mapped[0], observations={})
    for phase in ("mapped", "afterRelease", "dwell"):
        if phase == "dwell":
            time.sleep(3)
        state, panel, observation = prediction_sample(selector, first["id"])
        sample["observations"][phase] = observation
        r.record(label+"-"+phase, len(r.log) == mark+1 and state["preedit"] == reading
                 and state["value"] == before["value"]+reading, state=state, panel=panel)
        if phase == "mapped":
            continue
        # Use the earliest post-key X11 sample, before WebDriver or image capture.
        if phase == "afterRelease":
            panel = first
        sample[phase] = [panel["x"], panel["y"]]
        observation["elapsed"] = time.monotonic()-started
        if measure:
            root = r.desktop.root.get_geometry()
            rects = measure()["rects"]
            win = display.create_resource_object("window", panel["id"])
            geom = win.get_geometry()
            pos = r.desktop.root.translate_coords(win, 0, 0)
            observation["bounds"] = dict(
                phase=phase, window=panel["id"], screen=[root.width, root.height], panel=[pos.x, pos.y, geom.width, geom.height],
                border=geom.border_width, size=[panel["width"], panel["height"]], rects=rects)
        path = r.capture(label+"-"+phase)
        region = r.crop(path, dict(left=panel["x"], top=panel["y"], right=panel["x"]+panel["width"],
                                    bottom=panel["y"]+panel["height"]), label+"-"+phase+"-panel")
        r.record(label+"-"+phase+"-rendered", len(region.getcolors(region.width * region.height) or []) > 8)
    sample["seconds"] = time.monotonic()-started
    r.record(label+"-identity", prediction_identity(sample, reading), sample=sample)
    trace = r.driver.execute_script("return window.__nativeImeProbe.trace")
    r.record(label+"-session", sum(e["type"] == "compositionstart" for e in trace) == 1
             and all(e["trusted"] and e["focused"] and e["type"] not in ("blur", "focus", "compositionend")
                     for e in trace), trace=trace)
    return dict(sample, command=mark, receiver=receiver, idle=before, trace=trace, keys=[c["args"][-1] for c in r.log[mark:]],
                preedit=state["preedit"], selection=[state["selectionStart"], state["selectionEnd"]])


def scenario(label, edge, confirm, origin):
    r.tab("application")
    r.ime(False)
    r.refocus_application(label, None)
    r.key("End")
    r.key("Return")
    r.wait(lambda: r.app_item()["canonical"] == "" and r.app_state()["value"] == "", "new prior item")
    prior_panel = observe(r.APP_RECEIVER, label+"-prior", "i", "い")
    prior = r.app_line(r.app_item()["id"], 0, 1)["rects"][0]
    r.key("Return")
    r.wait(lambda: r.app_item()["canonical"] == "い" and not r.app_state()["composing"], "prior commit")
    r.ime(False)
    r.key("Return")
    r.wait(lambda: r.app_item()["canonical"] == "" and r.app_state()["value"] == "", "current item")
    item = r.app_item()["id"]
    host = f'.outliner-item[data-item-id="{item}"] .item-text'
    prefix = "abcdefghijklm"
    if edge:
        prefix = r.driver.execute_script("""
          const el = document.querySelector(arguments[0]), ctx = document.createElement("canvas").getContext("2d");
          ctx.font = getComputedStyle(el).font;
          return "x".repeat(Math.floor((el.getBoundingClientRect().width-24)/ctx.measureText("x").width));
        """, host)
    r.type_text(prefix)
    r.wait(lambda: r.app_item()["canonical"] == prefix and r.app_state()["selectionStart"] == len(prefix), "prefix")
    start = geometry(host)
    r.record(label+"-baseline", r.app_state()["value"] == prefix and r.app_state()["selectionEnd"] == len(prefix))
    check_edge = label == "edge" and r.driver.capabilities["browserName"] == "chrome"
    app = observe(r.APP_RECEIVER, label+"-app",
                  measure=(lambda: r.app_line(item, len(prefix), 1)) if check_edge else None)
    line = r.app_line(item, len(prefix), 1)
    current = line["rects"][0]
    session = r.app_state()["compositions"]
    r.type_text("aaaa")
    r.wait(lambda: r.app_state()["preedit"] == "あ"*5, "continued reading")
    visibility = r.reading_visibility(r.APP_RECEIVER, label, lambda text, segment: r.app_line(item, len(prefix), len(text), segment))
    r.record(label+"-continuous", r.app_state()["compositions"] == session)
    rows = len(r.app_line(item, len(prefix), 5)["rects"])
    r.key("Return" if confirm else "Escape")
    expected = prefix + ("あ"*5 if confirm else "")

    def finished():
        state, doc = r.app_state(), r.app_item()
        if (not state["composing"] and state["value"] == doc["canonical"] == doc["rendered"] == expected
                and state["selectionStart"] == state["selectionEnd"] == len(expected) and not doc["selections"]
                and doc["cursors"] == [dict(itemId=item, offset=len(expected), isActive=True)]):
            return doc

    after = r.wait(finished, "exact document and selection")
    r.tab("reference")
    r.place_reference(start, prefix)
    r.driver.execute_script('document.querySelector("#reference").style.height=arguments[0]+"px"', start["height"])
    r.ime(False)
    r.os_click(origin["x"]+start["left"]+4, origin["y"]+start["top"]+10)
    r.key("End")
    ref_start = geometry("#reference")
    r.record(label+"-reference", all(r.state("#reference")[k] == len(prefix) for k in ("selectionStart", "selectionEnd"))
             and r.state("#reference")["value"] == prefix)
    ref = observe("#reference", label+"-ref",
                  measure=(lambda: r.reference_line("あ")) if check_edge else None)
    glyph = r.reference_line("あ")["rects"][0]

    r.key("Escape")
    r.wait(lambda: not r.state("#reference")["composing"], "reference cancel")
    return dict(label=label, prior=prior, priorPanel=prior_panel, current=current, referenceCaret=glyph, application=app,
                reference=ref, start=start, referenceStart=ref_start, rows=rows, visibility=visibility["verdict"],
                after=after, prefix=prefix, confirmed=confirm)


def check_chrome():
    """Exercise the image's real Chrome and native prediction on the reference."""
    r.desktop = r.NativeDesktop()
    try:
        launch("chrome")
        r.handles["reference"] = r.driver.current_window_handle
        r.driver.get(r.REFERENCE_URL)
        r.tab("reference")
        origin = calibrate()
        box = geometry("#reference")
        r.os_click(origin["x"] + box["left"] + 4, origin["y"] + box["top"] + 10)
        sample = observe("#reference", "chrome-reference")
        caps = r.driver.capabilities
        r.record("actual-browser", caps["browserName"] == "chrome")
        r.save("chrome-preflight", dict(ok=True, browser=caps["browserName"], version=caps["browserVersion"],
                                        sha=r.command("git", "rev-parse", "HEAD"), sample=sample,
                                        assertions=r.assertions))
    finally:
        r.save("commands", r.log)
        if r.driver:
            r.driver.quit()


if __name__ == "__main__":
    browser = sys.argv[1]
    if browser == "--check-chrome":
        check_chrome()
        sys.exit(0)
    r.desktop = r.NativeDesktop()
    (r.OUT / "prediction.json").unlink(missing_ok=True)
    try:
        origin = start_browser(browser)
        caps = r.driver.capabilities
        limits = prediction_limits(calibration)
        result = dict(browser=caps["browserName"], version=caps["browserVersion"], origin=origin,
                      calibration=calibration, tolerance=limits, dpr=r.driver.execute_script("return devicePixelRatio"),
                      revisionCommand=len(r.log), sha=r.command("git", "-C", str(r.ROOT), "rev-parse", "HEAD"),
                      tree=r.command("git", "-C", str(r.ROOT), "rev-parse", "HEAD^{tree}"),
                      ime=r.command("dpkg-query", "-W", "fcitx5", "fcitx5-mozc"), scenarios={})
        r.record("actual-browser", result["browser"] == browser)
        for label in ("mid", "edge", "cancel"):
            case = scenario(label, label != "mid", label != "cancel", origin)
            case["checks"] = prediction_checks(case, browser, limits)
            result["scenarios"][label] = case
            r.save("prediction", result)
        # Preserve cancellation evidence even when a completed placement comparison
        # failed. Missing observations still abort immediately.
        for label, case in result["scenarios"].items():
            r.record(label+"-prediction", all(case["checks"].values()), checks=case["checks"])
        # Only the first map is displaced. A correct later panel cannot repair it.
        bad = dict(case, application=dict(case["application"], mapped=case["reference"]["mapped"].copy()))
        bad["application"]["mapped"][0] += 60
        result["control"] = prediction_checks(bad, browser, limits)
        r.record("displaced-map", [k for k,v in result["control"].items() if not v] == ["mapped"])
        r.save("prediction", result)
    finally:
        r.save("commands", r.log)
        if r.driver:
            r.driver.quit()
