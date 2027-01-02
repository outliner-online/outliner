# Required E2E OS acquisition boundary

Ordinary `CI` → `Test E2E` and ordinary `ci-test-e2e.yml` dispatch now run all
30 existing Chromium/Firefox matrix rows in the same resolved immutable runtime.
A dedicated producer builds the OS runtime on main daily and on demand. Failed
builds leave the prior verified good digest available to ordinary PR/push CI. This
prioritizes stability over image pull time. Selection coverage, test commands,
shards, retries, reports, startup evidence, required completion check names and
failure propagation are unchanged. Production-build worker checks and independent
infrastructure regression jobs retain their existing setup; this is not a claim
that every CI job is free of OS acquisition.

The producer also publishes a separately verified Ubuntu 24.04 Native IME
runtime with its own pointer and promotion receipts. Ordinary E2E continues
to use its v1 pointer and resolver contract.
See [Native IME runtime and rollout](native-ime-regression.md#ubuntu-runtime-and-rollout-6343).

The legacy **Build Test Container** workflow loads and verifies the image
locally on pull requests with a read-only checkout token. Its separate
publisher retains GHCR login and publication for pushes and manual dispatches.

## Trusted bootstrap

The reviewed bootstrap contract is `.github/container/e2e-runtime.json`. Only an
authenticated, explicit `MANIFEST_UNKNOWN` for the dedicated good pointer, followed
by a successful digest-verified read of the known image, permits first bootstrap:

`ghcr.io/outliner-online/outliner@sha256:ded22441e0038e22ddae4f9d72df65b6ee6f97c15397c4fe01008f7981cd9edc`

Read back on 2026-12-11 through GitHub GET endpoints:

- Main was `d4eac49921b8ea0538d70288c1bdba00386369f6`, identical to checkout HEAD.
- [Official Build Test Container run](https://github.com/outliner-online/outliner/actions/runs/48436438901)
  succeeded on a main push at `39ad4b20d46ed9d5bb3b01d646a296fda7500a70`.
- [Build job](https://github.com/outliner-online/outliner/actions/runs/48436438901/job/148776393405)
  logs show that source revision label, export of this manifest-list digest,
  completed GHCR pushes and matching `containerimage.digest`. This proves
  publication provenance. Its `Verify required OS tools in the built image`
  step was **skipped** (read back from job step metadata); this push run does
  not prove post-publish OS-tool or application verification.
- Pilot implementation at `8ea5e92a3b3ecddbdd579520744e3a0281132653` was read
  without changes. The supplied five successful Chromium new-5 pairs are
  feasibility evidence, not coverage of all production rows or Firefox.
  [Pilot run 48517893449](https://github.com/outliner-online/outliner/actions/runs/48517893449)
  job metadata was also read back: both baseline and authenticated candidate
  completed successfully; ordinary application matrix jobs were skipped in
  that manual comparison. The supplied 43-test, five-pair results apply to
  Chromium new-5, not to the new required workflow's full matrix.

No image publication, new secret or external setting change is needed to
bootstrap this change. Anonymous pulls of this GHCR image return 401, as found
in independent review. Job-level permissions replace inherited permissions:
the consumer explicitly grants only `contents: read`, existing `pull-requests:
write`, and `packages: read`. Container credentials use `github.actor`
and `github.token`, matching the working pilot's job-token route.
The separate resolver uses only contents/package read permissions. The
existing `ci.yml` caller already supports this permission and is unchanged.
Pull/access failure fails the job before steps; there is no tag lookup,
privileged Docker invocation, package write grant or live APT fallback.
Do not replace the digest with `latest`.

Jammy's `/usr/bin/python3` creates an isolated venv for the existing pinned
`loguru==0.7.3 PyYAML==6.0.3`; host setup-python toolcache binaries are incompatible
with this image's glibc. Node remains selected by setup-node at 22. Java 21 and
required dpkg packages/tools are verified. The consumer manifest/OS/platform gate
and browser gate fail closed before service startup. Bootstrap digest authenticity comes from the independently read-back trusted
producer and checked-in literal. After daily promotion, the resolver validates
the registry pointer, immutable image/config bytes and trusted producer labels;
a self-declared environment variable alone is not verification.

## Current PR source and dependency updates

No `/cache` app files or node_modules are copied, linked or used via NODE_PATH.
Exact cache restore versus four ordinary `npm ci` commands is unchanged. Container
npm/tool cache keys add digest, actual Node version, architecture and OS hash;
there are no cross-runtime restore prefixes. Direct-runner cache keys remain
unchanged. The prebuilt route does not restore a browser cache over the image.

The installed `@playwright/test`, `playwright` and `playwright-core` must match the
current client lockfile. That local CLI runs **browser-only** `install` for the
selected engine (bounded at 180 seconds including validation). With matching
baked browsers it reuses them. A genuine Playwright update downloads the new
locked revision into `/ms-playwright`, then verifies its registry executable path,
revision and real headless launch/version against that installed SDK's browsers.json.
Old baked browsers cannot satisfy the gate. Missing native libraries, unsupported
SDK metadata, download or launch failures stop before app tests; no `install-deps`,
APT, executable override or Chromium fallback marker is accepted. Browser downloads,
npm, Python packages, action downloads and Firebase emulator JAR acquisition remain
network dependencies. This change separates Ubuntu package acquisition only.

## Daily producer and durable last-known-good pointer

GitHub schedules `.github/workflows/e2e-runtime.yml` daily at 18:37 UTC / 03:37 JST,
20 minutes after CI infrastructure. GitHub can delay or drop scheduled events.
To start a fresh build, open **Actions → Build daily E2E OS runtime → Run workflow**,
select `main`, and click **Run workflow**. From a checkout, use
`gh workflow run e2e-runtime.yml --ref main`.

Only `schedule` and `workflow_dispatch` on `outliner-online/outliner` at
`refs/heads/main` can start the build. Both triggers use the same concurrency
group, native checks and promotion procedure. Promotion rechecks the repository,
event, ref, exact workflow and run attempt. Only the build and promotion jobs
can write packages. Native admission and app jobs have read access.

The small context contains only `Dockerfile.e2e-runtime`, the existing bounded
OS installer and OS verifier. It builds official Playwright/Jammy at main's
locked Playwright version, Java/tools and Canvas build libraries. It contains no
project source, npm installs, app node_modules or `/cache`. The legacy full-image
`build-container.yml`, its Dockerfile and separate server images remain unchanged;
their other consumers must continue receiving fresh app dependency trees.

Each build attempt publishes a unique `e2e-runtime-candidate-<run>-<attempt>` tag
in the same GHCR package. Candidate publication is not promotion. The exact OCI
image digest is pulled and executed with network disabled and a read-only,
version-pinned verification SDK mounted outside the image. The OS verifier,
Java 21, actual Chromium and Firefox launches, revision/version checks and DOM
rendering must all pass and produce a fresh run/source/digest-bound proof.

After those offline checks, two native admission jobs use the candidate's exact
digest as their job container. They run the ordinary `setup-e2e-deps` action,
checkout server build, bounded service startup and readiness gate, then the full
`basic` and `firefox-selection-basic` shard commands. There is no reduced test
configuration or per-PR image build. A candidate-only resolver verifies the
immutable manifest/config and trusted main producer identity before setup;
ordinary consumers cannot use that admission route.

`record-runtime-admission.py` requires the actual checkout SHA, fresh successful
startup state and completion nonce, the exact browser runtime receipt, and the
complete passing Playwright report for the expected shard after startup. It emits
only fixed native outcomes, counts and report hash, bound to both producer and
consumer repository/workflow/source/ref/run/attempt identities. Failed startup
retains only the existing sanitized diagnostic snapshot and cannot receive test
credit. Browser-only success cannot create an admission receipt.

A further read-only native control job requires those genuine successful
receipts and uses the same immutable candidate in a fresh container. It first
accepts the unmodified proofs through `promote --validate-only`, which executes
the ordinary writer's complete payload validation and candidate reads with pull
scope and omits the sole PUT. This option is valid only for `promote`; default
promotion still performs its one atomic write.

The control prepares ordinary dependencies and the server, then exposes the real
PATH through temporary links that omit only `pm2`. It executes the existing
startup entry point and requires exactly two bounded attempts ending with
`pm2`, `pre_readiness`, exit1 and completed cleanup. No application tests run.
The actual failed startup must produce no completion marker, app report or
admission receipt; the real receipt CLI and read-only promotion validator must
refuse that missing receipt with the exact sanitized refusal category. An exit1
from authentication, network access or another fault is inconclusive and fails
the control. Original proof bytes and the deliberate missing path are checked
before and after each validation. Separately labelled partial/stale/mismatched copies
of the genuine positive receipts must also be rejected. Original native
identities, timestamps and evidence are retained unchanged.

Before and after these controls, authenticated reads preserve the actual prior
pointer bytes and their digest/hash plus the ordinary resolver's original
output. Every value must remain identical. An authenticated initial absence can
remain absent through the existing bootstrap resolver; no control restores or
rewrites a pointer. The bounded artifact records original safe startup evidence,
proofs, deliberate negative mutations, command outcomes and both selection
snapshots. A failed control blocks promotion.

The final success-only job requires both native admission jobs, the negative
control job and their exact-attempt artifacts. Its writer independently rejects missing receipts, partial receipts,
wrong or duplicate shards, unsuccessful readiness, absent execution, and any
stale or mismatched identity before any pointer write. It checks the original
browser proof, fetches the immutable image and config by digest, and validates
platform and producer labels. It atomically PUTs
an OCI index at `ghcr.io/outliner-online/outliner:e2e-runtime-good-v1` containing
one linux/amd64 image descriptor and verified-two-engine annotations. Reserved
labels bind the contract, exact main source SHA, run ID, Playwright version,
repository source URL, `refs/heads/main` and the exact trusted workflow identity.
The tag and its referenced image are registry records, not expiring Actions
artifacts. Candidate tags retain earlier successful digests as well.

Any build/acquisition/upload/OS/browser/native-startup/test failure or cancellation before this PUT
leaves the old good pointer untouched. An unsuccessful day therefore does not
force app CI to rebuild or use Ubuntu archives. Once the registry accepts the
final atomic PUT, the new verified pointer is committed; cancellation or a lost
acknowledgement after that point may leave the new valid pointer in place.
There is no rollback to an unverified candidate. A corrupt/unreadable existing
good pointer fails closed; there is no stale artifact or `latest` fallback.

Both ordinary workflow_call and workflow_dispatch paths run `resolve-runtime`
once. With the existing job token it authenticates to the fixed GHCR namespace,
reads the good index once, verifies its response digest, exact descriptor and
annotation shape, then verifies the referenced manifest/config SHA-256 and
matching trusted labels. Matrix container initialization and runtime evidence
use the resulting **canonical digest output**, never the mutable tag. Registry
blob redirects are limited to HTTPS GitHub storage and never receive the token.
All reads have transport/size budgets and the resolver job has a five-minute
budget. No credential or registry body is printed.

Only an authenticated 404 whose errors are explicitly `MANIFEST_UNKNOWN` permits
bootstrap, and the fixed bootstrap digest must itself be fetched and verified.
401/403, timeouts, 5xx, malformed JSON, unknown 404 responses, mismatched labels,
ambiguous manifests, content corruption or an inaccessible bootstrap stop CI.
Absence is reported explicitly as bootstrap. Once a good pointer exists, the
fixed image is not a substitute for any unexpected error. No automatic mutable
candidate selection or fallback acquisition occurs.

Per-PR browser/npm lockfile behavior remains as described above. If an update
requires native OS changes, review those changes on main for the next scheduled
producer; do not add APT repair or PR publication to app CI. A failed day retains
the prior runtime, while an incompatible PR browser revision still fails closed.

## Native GitHub verification after review

Use an ordinary PR CI run (not pilot mode), with an unchanged PR SHA, then inspect
that same attempt. Verify all 30 existing matrix jobs, selection coverage and
new-2/new-3/new-4 completion checks. Include Firefox and onprem, cold dependency
cache and a subsequent exact cache hit. Confirm container initialization uses the
single resolved digest and successful authentication using the existing job token; confirm setup runs the prebuilt verifier and does not invoke
direct OS setup/APT. Existing npm cache-hit behavior must remain visible.
Successful shard runtime JSON records the digest, producer source/run, current
Playwright version, executable/revision/version and CI attempt. Existing startup
verification still gates tests and existing artifact policies apply; pre-startup
failures intentionally retain only safe startup diagnostics, not raw setup logs.

For the update route, review a temporary PR lockfile update and ensure the new
actual revision launches, or fails closed for missing native dependencies.
Independently verify mismatch/launch failure cannot make aggregate checks green.
A failed image pull or browser verification is a failed app check, never a skipped
success. Native CI has not been launched from this scratch checkout.

## Earlier-head local validation (742e624, 2026-12-11)

Commands ran in this isolated checkout; no source or lockfile was substituted.
Root and client `npm ci --ignore-scripts --offline --no-audit --no-fund` succeeded.
The shared package received the normal `../client/node_modules` link. ENV tooling
used client lockfile Vitest 5.1.2 via local, ignored node_modules links after the
separate ENV dependency install could not fetch an uncached package.

| Command                                                                                                                                             | Result                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `XDG_CACHE_HOME=/tmp/os-split-cache node_modules/.bin/dprint fmt` with the explicitly named changed files                                           | Passed for selected supported files; YAML excluded by root config; cache redirected because default home cache is read-only                             |
| Same explicit paths with `dprint check`                                                                                                             | Passed                                                                                                                                                  |
| `python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_e2e_runtime.py' -v`                                                                | 4 passed, including actual installed SDK registry paths for both engines, stale root rejection, fail-closed manifest and unchanged contracts            |
| `bash scripts/run-env-tests.sh --isolated env-firefox-ci-promotion-934d0f2a.spec.ts`                                                                | 7 passed                                                                                                                                                |
| Parse all `.github/workflows/*.yml` with PyYAML; `bash -n` on Bash run bodies in the changed workflow/action after substituting Actions expressions | Passed                                                                                                                                                  |
| `node --check scripts/ci/verify-e2e-runtime.cjs`; `git diff --check`                                                                                | Passed                                                                                                                                                  |
| `cd client && npm run build`                                                                                                                        | Passed after normal shared link setup                                                                                                                   |
| `cd client && npx tsc --noEmit --project tsconfig.json`                                                                                             | Passed after build generated SvelteKit types                                                                                                            |
| `cd client/e2e && npx tsc --noEmit --project tsconfig.json`                                                                                         | Failed: missing server dependencies, including firebase-admin, express and hocuspocus                                                                   |
| `npm ci --prefix server --ignore-scripts --offline --no-audit --no-fund`                                                                            | Missing cached `standardwebhooks-1.4.2.tgz`                                                                                                             |
| `npm ci --prefix scripts/tests --ignore-scripts --no-audit --no-fund --offline`                                                                     | Missing cached `@rolldown/pluginutils-1.1.1.tgz`; online retry with `--fetch-retries=0 --fetch-timeout=10000` failed DNS (`EAI_AGAIN`)                  |
| `actionlint .github/workflows/ci-test-e2e.yml`                                                                                                      | Unavailable: executable not installed; YAML/Bash/contract validations above are not a substitute for actionlint                                         |
| `bash scripts/tests/test-container-os-packages.integration.sh`                                                                                      | Blocked: Docker socket permission denied                                                                                                                |
| `bash scripts/run-env-tests.sh --isolated env-direct-runner-os-acquisition-5921b0ad.spec.ts`                                                        | Suite fails at its mandatory Docker preflight (`EPERM`); all 11 cases unexecuted                                                                        |
| `python3 -m unittest discover -s scripts/tests -p 'test_ubuntu_mirror*.py' -v`                                                                      | 91 tests, 9 failures at the real sudo boundary: sandbox sets no-new-privileges                                                                          |
| `python3 -m unittest discover -s scripts/tests -p 'test_bounded_e2e*workflow*.py' -v`                                                               | 16 tests, 10 failures; startup fixtures report orphaned children/early child exit in this process environment; unresolved locally, supervisor unchanged |
| `cd client && npm run test:e2e:basic`                                                                                                               | 8 failed, 41 did not run, plus setup error: Chromium launch aborts with sandbox socket `Operation not permitted`                                        |

The real consumer OS tool check also fails on this host's missing `git-lfs`;
this host is not the pinned container. Its Node is 24.22.1, whereas CI selects 22.
Image pull, image-owned Python bootstrap, full native browser launches, emulator
readiness, all real shard cases and cache behavior still require native GitHub
verification. No security setting was loosened to make local tests pass.

Next-session prompt: Proceed sequentially. Review the local diff and these
limitations first. After separately authorized publication for review, run the
ordinary exact-PR-SHA CI entrypoint, inspect all 30 rows and completion checks,
then validate a lockfile browser update and cold/warm caches. Resolve failures
before considering merge. Do not publish, dispatch, merge or deploy under this
local-only session's authorization.

## Independent pre-publication review correction

At the earlier head the consumer declared `packages: read` and job-token container credentials.
`ci.yml`, publisher permissions, external settings and #6107 are unchanged.
Opaque whole-workflow/npm SHA assertions were replaced by focused assertions for
exact 30-shard membership, caller dependency gates, completion identities/needs,
current-source npm commands/cache conditions, prebuilt acquisition boundary and
exact consumer credentials/permissions. Existing workflow layout is preserved.

Repeated checks after this correction:

- `python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_e2e_runtime.py' -v`: 4 passed.
- `bash scripts/run-env-tests.sh --isolated env-ci-container-package-read-8a37d29f.spec.ts`: 7 passed.
- `bash scripts/run-env-tests.sh --isolated env-firefox-ci-promotion-934d0f2a.spec.ts`: 7 passed.
- Repository-native `dprint output-file-paths` selects the runtime JSON, verifier
  CJS, package-access spec TS and this Markdown from the affected files. Root
  `dprint.json` explicitly excludes `**/*.yaml` and `**/*.yml`, despite loading
  a YAML plugin; Python is also outside its plugins. The earlier explicit-path
  dprint check did **not** format/verify workflow/action/feature YAML. Those files
  receive PyYAML structural parsing and changed run bodies receive `bash -n`.
  No formatting-config change or broad workflow reformat is included.

Hosted verification remains required: authenticated digest initialization in an
ordinary exact-PR-SHA run, all 30 matrix rows including #6107's core-6 and Firefox,
selection and completion checks, then cold/warm caches and a genuine browser
lockfile update. Successful pilot use is evidence for the credential/bootstrap
route, not proof that this corrected required workflow has run. Root will perform
the actual PR CI review; this local session did not publish or dispatch it.

## Daily-path local validation and remaining hosted work

The new schedule has not been dispatched or run here. Existing native CI for
742e624 does not validate this new local head. Production merge must remain
pending until the new head's normal PR CI validates, including core-6 and all
Chromium/Firefox rows and completion checks. #6107 remains independent.

- `python3 -m unittest discover -s scripts/tests -p 'test_e2e_runtime_producer.py' -v`: 4 passed;
  schedule/trust/separation, both normal entrypoints, bootstrap/error classification
  and consumer canonical-resolution/fail-closed checks.
- `python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_e2e_runtime.py' -v`: 4 passed;
  earlier 30-shard, npm, browser metadata and authentication conditions retained.
- `python3 -m unittest discover -s scripts/tests -p 'test_daily_e2e_runtime.py' -v`:
  5 errors before protocol execution because this sandbox forbids even loopback
  socket creation (`EPERM`). These tests use real local HTTP auth/GET/PUT and
  content-addressed files; no registry methods or production commands are mocked.
  They cover prior-good retention on failed proof, promotion/selection of a new
  digest, explicit missing-pointer bootstrap and fatal auth/server/integrity errors.
  They must run in native CI; no skip or sandbox relaxation was added.
- `bash scripts/run-env-tests.sh --isolated env-ci-container-package-read-8a37d29f.spec.ts`: 7 passed.
- `bash scripts/run-env-tests.sh --isolated env-firefox-ci-promotion-934d0f2a.spec.ts`: 7 passed.
- `bash scripts/run-env-tests.sh --isolated env-new4-native-shards-5997c1a0.spec.ts`: 3 passed.
- `git diff --exit-code -- .github/workflows/build-container.yml .github/container/Dockerfile .github/workflows/ci.yml`: passed; legacy producer and caller unchanged.
- `cd client && npm run build`: passed. `cd client && npx --no-install tsc --noEmit --project tsconfig.json` and a direct `client/node_modules/.bin/tsc --noEmit --project client/tsconfig.json` check passed.
- `cd client/e2e && npx --no-install tsc --noEmit --project tsconfig.json`: still fails on missing server dependencies (firebase-admin, hocuspocus, pino and others), as recorded for the earlier head.
- Actionlint remains unavailable in this checkout. YAML and shell validation do not replace its hosted check.
- Producer/consumer Python parsed with Python 3.10 grammar; changed workflow YAML
  and Bash run bodies passed structural parsing and `bash -n`; both CJS files
  passed `node --check`. Repository dprint still excludes YAML; native supported
  CJS/TS/Markdown and Dockerfile formatting is checked separately.

After review, root should first publish the new head for ordinary PR CI without
merging. Confirm its bootstrap or existing-good resolution evidence and one digest
across all 30 shards, including core-6 and Firefox, plus existing failure gates.
Actual scheduled main publication, GHCR OCI-index compatibility, redirect/auth
behavior and offline image probes remain hosted-only verification. After the
trusted schedule is available on main, observe a successful daily promotion,
subsequent app CI selecting it, and a controlled failed pre-promotion attempt
retaining that prior digest. Do not infer these from local protocol fixtures.
Also retain cold/warm npm cache and genuine PR browser-lockfile update checks.
No publication, dispatch or merge occurred in this session.

Next-session prompt: Proceed sequentially: review the local daily-runtime diff,
run native PR CI on the new exact head, resolve failures before merge, then verify
the actual trusted scheduled promotion and prior-good retention. Existing CI on
742e624 and #6107's independent retry are not validation of these new changes.

## Native compatibility corrections before daily publication

Supplied hosted evidence for old head `742e624f60e496a1fb1d4721d5bd27b1803553a6`:
[CI run 48653806235](https://github.com/outliner-online/outliner/actions/runs/48653806235)
verified authenticated image pull and
[Chromium core-6 job 149537760623](https://github.com/outliner-online/outliner/actions/runs/48653806235/job/149537760623)
passed 16 tests. This is actual evidence for that earlier head, not the daily
revision or these local compatibility corrections.

[Firefox job 149537760822](https://github.com/outliner-online/outliner/actions/runs/48653806235/job/149537760822)
failed because Firefox ran as uid0 with `/github/home` owned by uid1001. Firefox
rejects root in another user's session. The shared `firefox-browser-home.cjs`
helper creates a fresh process-owned 0700 directory under RUNNER_TEMP and passes
HOME only through Playwright launchOptions.env. Both the prebuilt verification
launch and the Firefox selection projects in the actual production config use
it. Node, npm, Firebase, their caches, Chromium and direct/non-container Firefox
keep their original environment. There is no global HOME assignment, chown,
capability or browser sandbox flag change. Private directories live only for the
job's temporary-directory lifetime. Producer Docker smoke keeps its same-user HOME.

[Yjs gate job 149537760866](https://github.com/outliner-online/outliner/actions/runs/48653806235/job/149537760866)
passed earlier startup but failed when `ss` was absent in the immutable bootstrap.
The future daily Dockerfile now installs iproute2 through the bounded installer,
checks `ss` during build and exercises it again in the candidate smoke. Shared
legacy full-image installation/verification is unchanged.

The shared `assert-no-tinylicious.sh` keeps its existing ps/awk process check and
native ss/awk path. Only when `command -v ss` finds no executable does it invoke
the read-only Linux TCP parser. Both `/proc/net/tcp` and `/proc/net/tcp6` must be
readable, have valid headers and complete valid rows. LISTEN state 0A on TCP
7072/7082/7092 in either family fails the guard. Missing, unreadable, oversized,
non-ASCII or malformed evidence also fails. An available but failing ss does not
fall back to proc. No APT, listener skip or assumed absence is introduced. The
Yjs workflow's before/during/after calls all use this shared guard; other ss use
in the separate Windows/Linux PoC is outside this required gate.

Focused checks after these compatibility changes:

- `python3 -m unittest discover -s scripts/tests -p 'test_e2e_runtime_firefox_home.py' -v`:
  2 passed. Real directory owner/mode, distinct private homes, unchanged parent and
  cache env, direct/Chromium behavior, and real production Playwright config plus
  worker/subprocess environment were exercised. The fixture needs no browser or
  sockets; actual root Firefox launches still require native CI.
- `python3 -m unittest discover -s scripts/tests -p 'test_e2e_runtime_listeners.py' -v`:
  4 passed. Both address-family fixtures and all three ports, non-listening and
  unrelated ports, malformed/unreadable evidence, actual live proc inspection,
  full production guard with a PATH of real tools omitting ss, and all Yjs call
  sites are covered.
- `node --test --test-name-pattern='absence guard' scripts/ci/tinylicious-cleanup.test.cjs`:
  existing native-route fixture passed, including ss failure and process detection.
- Fresh daily producer and earlier consumer unit suites: 4 + 4 passed. Fresh
  Firefox promotion and package-read ENV suites: 7 + 7 passed.

- Fresh `client/node_modules/.bin/tsc --noEmit --project client/tsconfig.json` and
  `cd client && npm run build` passed. The E2E TypeScript check still fails on
  the previously recorded unavailable server dependencies, not the new helper.
- Native dprint checks for changed CJS/TS/Markdown, Dockerfile formatting via the
  repository Dockerfile plugin, Bash syntax and `git diff --check` passed. YAML
  remains excluded by dprint and is parsed structurally instead.

The earlier five HTTP registry tests remain blocked by this sandbox's loopback
socket prohibition; root will run them externally. Actionlint and Docker/native
root-browser execution remain unavailable here. No hosted run of this daily head
was started. Before merge, root must require exact-new-head success for all four
Firefox shards, Chromium core-6, the retry-free Yjs guard before/during/after its
test, all 30 rows and completion checks. Then verify actual scheduled image
promotion and retention of the prior good digest after a failed producer. Do not
reuse old-head success as evidence for these corrections.

Next-session prompt: Proceed sequentially: review these local compatibility fixes,
run external loopback fixtures and publish only through root's authorized review
flow, require exact native success before merge, then verify scheduled promotion
and prior-good retention. No publication, settings, privileges or scopes changed.

## Container checkout paths and startup prerequisites

The job container must derive executable and evidence paths from its own checkout
working directory. The Actions `github.workspace` expression can resolve to the
runner host path while the container checkout is mounted at `/__w/...`; that host
path does not identify the container's npm executables. The dependency action now
adds `pwd -P` plus `node_modules/.bin` to `GITHUB_PATH`, and execution initialization
writes absolute report paths resolved by Node inside the container.

The December 12 startup incident in #6139 exposed this distinction: job
150598552891 mounted the checkout at `/__w/outliner/outliner`, but added
`/home/runner/work/outliner/outliner/node_modules/.bin` to PATH. The OS-only daily
runtime contains no global `pm2`, unlike the former bootstrap image. Startup now
checks required executables before effects and retains a fixed prerequisite token
through the bounded supervisor. Raw commands, process names and service output
remain excluded from startup artifacts. This correction establishes diagnostic and
path behavior; admission of future images still requires separate native service
and two-browser verification described in the daily admission gate above.
