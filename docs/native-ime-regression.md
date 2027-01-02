# Native IME regression (Issues #5501 and #6152)

`.github/workflows/native-ime-regression.yml` verifies the shared editor input
(`textarea.global-textarea`) with real OS-level Japanese input against a freshly built
copy of the revision under test. It runs on relevant pull requests and manual dispatch,
never against the archived PoC application pin.

The Ubuntu and Windows jobs record the application revision separately from the harness revision.
`verify-served-revision.mjs` compares the bytes Vite actually serves with the checkout's
`HEAD` for eight source files: `GlobalTextArea.svelte`, `KeyEventHandler.ts`, `Cursor.ts`,
`CursorTextUtils.ts`, `EditorOverlay.svelte`, `OutlinerItem.svelte`,
`compositionTextareaLayout.ts` and `EditorOverlayStore.svelte.ts`. It also requires
clean tracked application source trees.
Missing identity, assertions or required observations fail the job.

## Ubuntu runtime and rollout (#6343)

The scheduled and manually dispatched **Build daily E2E OS runtime** workflow on
`outliner-online/outliner:main` publishes separate candidate tags for Playwright and
Native IME through the same publisher. Native IME uses Ubuntu 24.04, Mozilla's
desktop Firefox deb, Fcitx5/Mozc, X11, Noto CJK fonts, and the compiler and libraries
for the Fcitx observer. Chrome for Testing Stable and its matching driver come
from the same release. The image contains neither an application checkout nor
a compiled observer. The image runs each desktop session as an unprivileged
user, as required by Mozc.

The producer pulls the exact Native IME candidate digest and verifies it with
networking disabled. Firefox exercises the live selection observer and
negative controls on the reference textarea, and Chrome exercises a real
native prediction on that textarea. A deliberately invalid Firefox executable
must fail. The producer retains the evidence and promotes the digest through
`native-ime-runtime-good-v1` only after the browser proof passes. The regular
Playwright producer continues to use `e2e-runtime-good-v1`. Either pointer
keeps its prior digest when its own candidate fails.

The native workflow offers four Ubuntu dispatch modes.

| Mode      | Ubuntu editor regression                             | Clean Ubuntu setup cases |
| --------- | ---------------------------------------------------- | ------------------------ |
| `auto`    | Direct during bootstrap, verified image after opt-in | All four                 |
| `compare` | Direct and verified image at the same selected SHA   |                          |
| `direct`  | Direct setup                                         |                          |
| `setup`   |                                                      | All four                 |

The setup cases also run daily at 19:17 UTC and on PRs that change the setup
boundary. Each case gets a clean Ubuntu 24.04 runner. Editor-only PRs run the
editor regression without scheduling the setup matrix. PRs and dispatches
that run the Ubuntu editor regression also run the existing Windows job.
Setup selection compares the synthetic merge to its first parent after checking
that its second parent matches the PR head. Same-repository PRs test their head
SHA. Fork PRs use the synthetic merge SHA.

1. Run **Build daily E2E OS runtime** from `main` to establish the first
   verified Native IME digest. Leave `NATIVE_IME_RUNTIME_ENABLED` unset during
   bootstrap. Image build logs identify the failed acquisition, extraction or
   verification stage and include HTTP status for browser and driver downloads. The Chrome
   version check reports the expected Stable release and the version reported
   by each executable. Each four-component version must match exactly.
2. Dispatch **Native IME regression** with `ubuntu=compare` on trusted `main` at
   the revision to qualify. The comparison artifact records checkout and served
   files, the resolved digest, conversion panel coordinates and displacement,
   prediction coordinates at map/release/dwell, and both job outcomes. Each lane
   must pass the same tolerance and verdict checks. Absolute coordinates
   can differ across browser builds. Missing, mismatched, or failed evidence
   fails the comparison.
3. Enable `NATIVE_IME_RUNTIME_PR_PREVIEW` for ordinary PR qualification.
   Run one same-repository and one fork editor-only PR based on current
   `main`. Both must run `ubuntu-firefox-fcitx5-preview` (named with the trigger SHA) through their normal
   `pull_request` events and skip the setup matrix. The required check follows
   the existing qualified image throughout preview. During initial bootstrap
   it follows the direct lane. Candidate resolution and execution run separately
   and a failed preview cannot replace the required verdict.
4. Dispatch **Verify Native IME qualification** from first-party `main` with
   the full image reference, the comparison artifact's pointer digest, and
   the three run IDs with attempts. The verifier reads the repository's
   Actions API for the exact attempts and downloads the named artifacts by
   their published checksums. It checks job outcomes, the promotion receipt,
   comparison revision, and PR origins using the hosted merge parents. Both
   origin checks require editor-only changes from a trusted main base, including
   on the actual PR merge. The verifier replays the recorded PR placement and
   prediction evidence with the existing thresholds. It emits an approval artifact
   only after all checks pass.
5. Review that approval artifact and record its `schema`, `image`,
   `pointerDigest`, `runs` and `verification` fields in
   `.github/container/native-ime-qualification.json` on trusted `main`.
   The file starts as `null`. Enable `NATIVE_IME_RUNTIME_ENABLED` only after
   the record is available. The active resolver matches the recorded image,
   pointer and evidence attempts against the successful verifier's Actions
   job identity. It then reads the approved registry index by digest. The
   verifier checks the qualification key before recording a success. New
   candidates use the daily pointer only in preview
   and comparison. Keep the active flag and approved record in place while
   qualifying a replacement. Preview evidence must be available during
   qualification. After successful qualification, active resolution uses Actions
   run and job records, so routine artifact expiration does not retire the
   approved runtime.

Ubuntu jobs derive the absolute evidence directory from the checkout's
physical path inside the runner, including inside the image container. The
browser, verdict, and PR staging steps use that directory. Uploads and the
comparison use the matching checkout-relative evidence paths.

The two resolvers run code checked out from `outliner-online/outliner:main`.
Their job tokens have read access to Actions results, repository source and
packages. The image jobs authenticate to the literal
`ghcr.io/outliner-online/outliner` with separate read tokens and check out the
tested revisions with credential persistence disabled. Preview requires a
successful first-party main producer attempt with a promotion receipt for the
exact OCI index and image digests. Registry labels alone cannot admit a Native
IME image. Package ACLs still govern who can change or delete registry tags.
A forged or deleted candidate pointer can cause a preview failure while the
approved workflow continues using its independent immutable index. Each promoted
Native IME index also has a run-and-attempt tag to keep it available by digest
when the candidate pointer moves.

A passing image admission proves the desktop runtime can emit native input and
candidate evidence. The editor verdict remains separate, including any existing
prediction-panel failure.

### Isolated image verification

From this checkout, a reviewer with Docker access can build and exercise the
production reference and failed-launch controls without a registry push or host
package installation. Stage a separate readable scratch checkout when the
original is private. The staging script copies only the probe source and a
local HEAD marker. The mount contains no original Git config, history, remotes,
environment files or credentials. The helper gives only the new mount trees
readable and traversable modes, including the positive and negative evidence
mounts under a private scratch parent. The original checkout keeps its permissions.

```bash
scratch=$(mktemp -d)
bash scripts/ci/prepare-native-ime-probe-checkout.sh \
  "$scratch/probe-checkout" "$scratch/evidence" "$scratch/failed"
bash scripts/ci/prepare-native-ime-context.sh "$scratch/context"
docker build --platform linux/amd64 --no-cache -t outliner-native-ime-local "$scratch/context"
docker build -t outliner-native-ime-broken -f - "$scratch/context" <<'EOF'
FROM outliner-native-ime-local
ENV IME_FIREFOX_BINARY=/bin/true
EOF
local_digest=$(docker image inspect --format '{{.Id}}' outliner-native-ime-local)
broken_digest=$(docker image inspect --format '{{.Id}}' outliner-native-ime-broken)
test "$local_digest" != "$broken_digest"
run_probe() {
  local evidence="$1" digest="$2"
  docker run --rm --network none --shm-size=1g \
    -e "GITHUB_SHA=$(git rev-parse HEAD)" -e GITHUB_RUN_ID=1 -e GITHUB_RUN_ATTEMPT=1 \
    -e GITHUB_EVENT_NAME=workflow_dispatch -e GITHUB_REF=refs/heads/main \
    -e GITHUB_REPOSITORY=outliner-online/outliner \
    -e GITHUB_WORKFLOW_REF=outliner-online/outliner/.github/workflows/e2e-runtime.yml@refs/heads/main \
    -e "IME_RUNTIME_IMAGE=ghcr.io/outliner-online/outliner@$digest" \
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/github/workspace \
    -e PYTHONDONTWRITEBYTECODE=1 -e IME_ARTIFACTS=/evidence \
    -v "$scratch/probe-checkout:/github/workspace:ro" -v "$evidence:/evidence" \
    "$digest" bash scripts/native-ime-regression/ubuntu/probe-runtime.sh
}
run_probe "$scratch/evidence" "$local_digest"
test -s "$scratch/evidence/proof.json"
if run_probe "$scratch/failed" "$broken_digest"; then
  echo 'Broken candidate unexpectedly passed' >&2
  exit 1
fi
test ! -e "$scratch/failed/proof.json"
```

The local image ID is a stand-in for the producer's registry manifest digest
in this isolated proof. The scratch marker identifies the source revision for
diagnostics. Use the trusted hosted evidence for promotion and qualification.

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

Both Ubuntu routes accept an absolute horizontal difference of up to and including
16 X11 pixels at each phase in both browsers. The vertical bound at DPR 1 is the sum
of each surface's largest absolute vertical pointer calibration residual (0–2 px).
The `tolerance` field in `prediction.json` records the X/Y calibration residual bounds.
Chrome's edge confirmation also requires both post-release panel bounds to be on
screen and clear of the observed glyph, including at dwell. The glyph comparison
allows two 1/64 CSS pixel layout units for range rounding across separate text nodes.
Each browser's `prediction.json` includes both caret positions, the comparison,
wrapped reading visibility, final document state and a 60 px displaced-map control.
The report and runtime comparison require complete evidence and agreement with the
recorded verdict. The new horizontal allowance does not requalify archived failures.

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
