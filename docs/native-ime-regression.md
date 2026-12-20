# Native IME regression (Issues #5501 and #6152)

`.github/workflows/native-ime-regression.yml` verifies the shared editor input
(`textarea.global-textarea`) with real OS-level Japanese input against a freshly built
copy of the revision under test. It runs on relevant pull requests and manual dispatch,
never against the archived PoC application pin.

Both jobs record the application revision separately from the harness revision.
`verify-served-revision.mjs` compares the bytes Vite actually serves with the checkout's
`HEAD` for eight source files: `GlobalTextArea.svelte`, `KeyEventHandler.ts`, `Cursor.ts`,
`CursorTextUtils.ts`, `EditorOverlay.svelte`, `OutlinerItem.svelte`,
`compositionTextareaLayout.ts` and `EditorOverlayStore.svelte.ts`. It also requires
clean tracked application source trees.
Missing identity, assertions or required observations fail the job.

## First prediction in Chrome and Firefox (#6180)

The Ubuntu job also requires Google Chrome and a matching chromedriver on PATH.
Each browser runs in a fresh X11 session. After committing at a different caret,
the test types one `a` through XTest and observes Mozc's unselected prediction
list for `あ`. It reconstructs the panel position at the X server's MapNotify
event, before later moves can hide displacement. It compares three positions
independently against an ordinary textarea at map time, immediately after key
release and after three seconds without input. The prior caret must also produce
a visible prediction before commit. Each observation requires the same XRes-owned
window, a fresh Fcitx sequence in the focused input context, an unselected list
(cursor -1) and the same browser composition epoch throughout that reading.

The two-pixel allowance covers integer screen rounding and pointer calibration
at DPR 1. The glyph comparison allows two 1/64 CSS pixel layout units for range
rounding across separate text nodes. Missing observations fail the report.
Each browser's `prediction.json` includes both caret positions, the comparison,
wrapped reading visibility, final document state and a displaced-map control.

## Ubuntu/X11 Firefox + Fcitx5 (AS-002, IME-7d2c6a91)

The harness runs graphical Mozilla Firefox under Xvfb (1600×1600, 96 DPI, DPR 1)
and Openbox. Fcitx5 uses the GTK frontend (`GTK_IM_MODULE=fcitx`), Mozc and inline
preedit. Every input keystroke comes from XTest (`xdotool`). Selenium navigates
and reads the application; positive runs never inject composition events, Japanese
text, focus, receiver geometry or application CSS.

- **Calibration.** Real X11 pointer positions must match Firefox's trusted mouse events
  within 1px using `mozInnerScreenX/Y`. Both tabs share the same window and screen origin.
  After focus clicks and before baseline geometry, the OS pointer is parked on neutral
  desktop space. The harness records hovered rows and their comment-button heights and
  requires no outline hover, so mobile hover controls cannot shift one tab's text region.
- **Six positive scenarios.** Empty item, after-existing-text and right-edge item,
  each with confirmation and cancellation. Ordinary OS clicks, End/Enter and typing
  create the items.
  - Right-edge runs resize the real Firefox window to 640px and type an ASCII prefix
    until one to two kana widths remain in the actual text region.
  - One native composition grows from 5 to 40 kana and shrinks to 10. Every stage
    converts, opens the real candidate list, changes its selection with Down and
    records placement.
  - The input must soft-wrap during composition, match the whole item's text width,
    and never widen document scroll width in any sampled stage or after the result.
    Idle input mode is outside the composing-layout assertion.
  - The right-edge long stage must actually occupy at least two visual lines.
  - Native selection must change and independently match browser preedit. Exactly one
    trusted composition covers the whole sequence.
  - Confirmation requires canonical Y.Text and rendered text to equal the prefix plus
    the native selected result, with the caret immediately after it. Cancellation
    restores prefix and caret. The native panel must close and stay closed.
- **Candidate identity.** `identity.py` verifies published window properties and the
  X server's X-Resource record of the owning client. The owner must be the launched
  Fcitx5 daemon; copying `_NET_WM_PID` alone cannot pass.
- **Independent native selection.** The test-only Fcitx5 addon
  (`selection-observer.cpp`) reads `CandidateList` on `InputContextFlushUI`, including
  `cursorIndex()`, selected candidate text and the focused `HighLight` preedit segment.
  It does not change the engine, panel or application.
  - Atomic snapshots include daemon PID, context UUID and an increasing sequence.
    Missing, stale, foreign, unfocused or ambiguous observations fail.
  - `selection.py` decodes only three known legacy script labels in this kana corpus;
    candidate text is never inferred from browser preedit.
  - Confirmation expectations replace the native focused segment with the candidate
    read from the list, keeping other native segments. Browser preedit and trusted
    `compositionend` must independently agree.
  - `--check-selection` exercises the observer, all three reading lengths,
    confirmation/cancellation and selection negative controls on a reference textarea
    without application services.
- **Matched soft-wrap reference.** A second tab contains an ordinary opaque native
  textarea, with the same complete prefix, text-region origin, width, font metrics,
  line height and wrapping properties as the item.
  - A throwaway one-kana composition measures the real item region, then is cancelled
    without confirmation or learning. The reference is positioned before composition.
  - `layout.js` groups actual DOM Range fragments into visual lines and measures the
    independently observed focused segment. Its extra measuring element exists only
    in the reference fixture; it never modifies the production input.
  - The native selected result, focused segment and reading must match exactly.
    Only incomparable native selection permits up to three paired attempts, all
    retained. Exhaustion fails; there is no reading-only fallback.
  - Comparable pairs must have identical composing-line and selected-segment geometry.
    Glyphs stay within the text region horizontally. The current anchor line must
    be visible; an arbitrarily long composition need not fit the viewport entirely.
- **Native reading visibility.** Every short/long/shrunk stage also captures the real
  kana reading before conversion, for both application and opaque native reference.
  Before one screenshot, native value and preedit must agree and remain unchanged
  across two rendering frames (bounded to two seconds). This read-only paint barrier
  does not retry screenshots until visibility passes; its before/after state is retained.
  Each glyph inside the viewport and unobscured by an owned native candidate panel
  must have at least 48/255 luminance contrast in its interior. The outer fifth is
  excluded so native underlines or borders alone cannot pass as a visible glyph.
  A solid opaque native background with transparent text fails even if other glyphs
  remain readable. Each observation retains the full screenshot and individual glyph
  rectangles, measured contrast and explicit occlusion reasons. At least one unobscured
  glyph must be observed; missing evidence fails. This fixed-corpus check is a visibility
  regression signal, not OCR or proof of candidate identity.
- **Native placement verdict.** The ordinary reference determines which visual line
  of the focused segment the platform anchors to. The application must correspond to
  that same line, without assuming that the OS always selects the final character.
  - Both `panel left − anchor-line left` and `panel top − anchor-line bottom` must
    differ from the reference by at most **2px**.
  - The panel must not cover the current anchor line by more than **2px**. Later,
    non-active lines may be covered when the normal native reference behaves that way.
    This deliberately replaces the old all-preedit non-overlap rule for wrapped text.
  - The desktop leaves room below every composing line for the panel, excluding
    desktop-edge relocation from this specific comparison.
  - Tolerances are declared before observations and derive from integer X11 versus
    sub-pixel layout rounding. They are never widened from observed results.
- **Live negative controls.**
  - Resize the real candidate panel by 3px and redraw without changing selection.
    The native selection predicate must reject that change, then the panel is restored.
  - With native evidence held fixed, corrupt browser preedit and trusted commit text;
    both must be rejected and the original/corrupted evidence retained.
  - Corrupt one actual reading-glyph observation to zero contrast while retaining
    the native reading and all other measured glyphs. The visibility predicate must
    reject it; the original and corrupted observations are preserved.
  - Reject Latin input without a panel, even with forced active flags, and a foreign
    window copying all public candidate properties and `_NET_WM_PID`.
  - Shift the receiver 60px right: only horizontal correspondence fails. Shift it
    60px down: only vertical correspondence fails. These placement controls use a
    1100px-tall native browser window and verify 80px of viewport room below the
    input plus the injected 60px shift, preventing unrelated browser auto-scroll.
  - Shift it up 1.25em: current-line overlap and vertical correspondence both fail,
    while horizontal correspondence remains valid. These defective styles exist
    only in their negative runs and are verified removed afterwards.

The old one-row/fixed-start proxy claims are superseded by #6152. Browser layout is
covered by `client/e2e/core/ime-composition-wrap-layout-7d2c6a91.spec.ts`; synthetic
browser composition is not OS candidate evidence. Native root screenshots and panel
crops retain the actual visual result. Position success alone does not establish
clause-decoration legibility on every platform.

`results.json` retains assertions, paired observations and controls. `report.py`
requires all six scenarios, actual wrapped line counts, three measured stages, both
position observations, per-stage reading visibility and the vertical/visibility negative
controls before reporting success.
Other evidence includes calibration, root screenshots, panel crops, native window
records and `native-regression.log` (also emitted to standard output).

## Windows Firefox + Microsoft Japanese IME (AS-003)

The Windows job reuses the prepared harness unchanged: Win32 `SendInput`, native UI
Automation candidate selection, and strict canonical Y.Text/cursor assertions. The
application, however, is the evaluated revision checked out separately into
`work/native-ime-app`. `scripts/native-ime-regression/windows/start-backend.ps1` builds
it in the same WSL2 Linux Compose backend and verifies the image label and the served
source. All PoC capabilities A–K must pass. This job establishes native editing results;
it does not establish wrapped candidate placement on Windows. `report.py` additionally requires:

- the one- and two-caret confirmation and cancellation scenarios, with confirmed text
  taken from the selected native candidate;
- all nine live document/cursor mutation controls rejected.

## Running

### Firefox package setup regression

The Ubuntu workflow runs the production `scripts/poc/native-ime/setup.sh` entry point in
four separate disposable Ubuntu 24.04 runners. The `fresh` case starts without Firefox,
and `repeat` runs setup twice. The `downgrade` case installs the authenticated Mozilla
package, fixture-repacks that same package with a strictly higher Debian version, and
pins the authentic version as the candidate before running production setup again. The
`install-failure` case holds that higher fixture package and requires the real Firefox
transaction to fail. Fixture preferences and repacked packages exist only on those
disposable runners and are never added by production setup.

Run one case only on an isolated Ubuntu 24.04 VM or container with `sudo`; these commands
mutate the host APT and dpkg state:

```sh
bash scripts/poc/native-ime/test-setup.sh fresh
bash scripts/poc/native-ime/test-setup.sh repeat
bash scripts/poc/native-ime/test-setup.sh downgrade
bash scripts/poc/native-ime/test-setup.sh install-failure
```

Each case stores candidate policy, the actual APT simulation/transaction, pre/post
installed versions, the package-owned `/usr/bin/firefox` executable result, and setup
logs below `job_logs/native-ime-setup/<case>`. A successful package setup is only a
provisioning result; it does not claim that a native IME assertion ran or passed.

### Full native regression

Manually dispatch **Native IME regression** on the branch to evaluate. Its jobs need
GitHub-hosted `ubuntu-24.04` and `windows-2025` runners. Locally, on a disposable
Ubuntu 24.04 machine with sudo, run as a non-root user (Mozc refuses to start as root):

```sh
bash scripts/poc/native-ime/setup.sh
sudo apt-get install -y g++ pkg-config libfcitx5core-dev nlohmann-json3-dev
bash scripts/native-ime-regression/ubuntu/run.sh --check-selection
(cd server && npm run build) && bash scripts/ci-e2e-start.sh
node scripts/native-ime-regression/verify-served-revision.mjs . http://127.0.0.1:7090 job_logs/native-ime-regression/ubuntu/application-identity.json
bash scripts/native-ime-regression/ubuntu/run.sh
for browser in firefox chrome; do
  IME_ARTIFACTS="$PWD/job_logs/native-ime-regression/ubuntu/$browser" bash scripts/native-ime-regression/ubuntu/run.sh --prediction "$browser"
done
python3 scripts/native-ime-regression/report.py ubuntu job_logs/native-ime-regression/ubuntu
```

The PoC reports under `docs/poc/` remain historical evidence for their pinned revisions.
