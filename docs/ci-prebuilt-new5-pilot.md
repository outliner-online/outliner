# Preliminary Chromium new-5 environment comparison

This is a disposable branch experiment, not a proposed default CI, runtime
upgrade, required check, merge or deployment. Supplied hosted evidence is limited
to the failed bootstrap run described below. This revision was validated offline
only; no live run was performed from this checkout.

## Invocation and guard

The workflow file already exists on default: `.github/workflows/ci-test-e2e.yml`.
GitHub resolves its dispatch implementation on the selected experiment ref. Do
not create a new branch-only dispatch workflow or dispatch the default ref.
The experiment files must first exist on the dedicated remote branch through a
separately authorized process. This revision has not been pushed or committed by this session.

After that separate authorization, the exact invocation is:

```bash
gh workflow run ci-test-e2e.yml --repo outliner-online/outliner \
  --ref dot/outliner-ci-prebuilt-new5-pilot \
  -f prebuilt_new5_pilot=true -f cache_bust=new5-python310-pair-01
```

The boolean defaults to false and is not a workflow_call input. When true, only
three jobs are eligible: the guard and the two new-5 jobs. The guard requires
`workflow_dispatch`, repository `outliner-online/outliner`, exact ref
`refs/heads/dot/outliner-ci-prebuilt-new5-pilot`, and a nonempty cache_bust matching
`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$`. Invalid input/ref fails the guard before either
measurement job starts; normal jobs depend on that validation result as well.
A skipped guard permits ordinary dispatch/call jobs; a successful guard suppresses
them only for the exact manual repository/ref/input tuple. A failed or cancelled
guard permits neither route. Workflow_call declares no pilot input and retains
all existing verify commands. No ordinary matrix, selection guard, or required
completion job runs in pilot mode. Default calls and ordinary manual dispatch
retain their matrix, permissions, reporting and artifact policies. No PR event
was added. Pilot jobs have independent names and no branch protection changes.

## Matched comparison

Both pilot jobs check out the same dispatch SHA and run the selected command
`npm run github:test:e2e -- --project=new-5` from `client/` through a pilot-only
helper. The normal E2E run script is byte-identical to commit `39ad4b20…`, including
its original generic new-5 invocation, standard log tee and reporting. Offline
regression tests compare the full original job steps and the pilot command's
arguments against that exact invocation. The pilot reuses the
existing dependency action, server build, bounded startup/retries, readiness
verifier, bounded E2E supervisor, Playwright configuration/reporters and retries.
It adds no parallel test harness. A timeout, missing report, failed verification,
failed pull or incomplete job is an unsuccessful measurement.

Baseline uses `ubuntu-latest` with the existing Node 22, JDK 21, OS and locked
Playwright setup. Candidate uses the previously published immutable image:

`ghcr.io/outliner-online/outliner@sha256:ded22441e0038e22ddae4f9d72df65b6ee6f97c15397c4fe01008f7981cd9edc`

Supplied provenance: source main commit
`39ad4b20d46ed9d5bb3b01d646a296fda7500a70`, build run `48436438901`, job
`148776393405`. This provenance and registry accessibility remain unverified
offline. No image is rebuilt or published. Node 22 is selected identically in
both jobs; the image's inherited Node is not an experimental runtime upgrade.
Candidate keeps its baked Java 21, OS and browser; it cannot download a replacement
browser or fall back to the baseline if compatibility fails.

The image's `/cache` app dependencies are never copied, linked or put on
NODE_PATH. npm's download cache is fresh per job. All four checkout lockfiles
supply app trees: an exact cache hit reuses them, otherwise `npm ci` installs
them. Pilot cache identities include the full installed Node version, OS-release
hash, architecture, variant/image digest, lockfile hashes and pair namespace.
No restore prefix crosses these boundaries; main setup keys remain unchanged
when pilot inputs are absent. Candidate does not restore a browser cache.

The runtime gate requires Node 22, Java 21, installed checkout Playwright package
versions equal to the client lock, no executable override/marker, a real
headless Chromium launch with the locked browser version, and localhost app
navigation. Existing startup evidence must prove successful current execution
with emulator readiness; an additional localhost Hosting `/api/health` check
must return the Functions health payload. These gates are implemented but have
not been run on hosted infrastructure.

The published Dockerfile runs setup with `SKIP_SERVER_START=1`; OS/browser/Java
preparation does not prove Firestore or Storage emulator JARs are already present.
The pinned Firebase CLI may download them on first startup, especially with an
effective `/github/home` different from the image build home. No new image build,
JAR cache restore, prefetch or distribution is added.

Pilot-only `pilot-startup-observation.json` records before/after file counts and
bytes for Firestore/Storage JAR name prefixes under `FIREBASE_EMULATORS_PATH`, if
set, otherwise effective `HOME/.cache/firebase/emulators`. It records whether
HOME is `/github/home`, without retaining arbitrary paths. Each directory scan
is capped at 256 entries and marks incomplete scans explicitly. File presence
is not JAR validation or proof a download occurred. The monotonic startup interval
starts immediately before the existing startup command and ends at the following
observation step, including retries and scheduling/observation overhead. It
excludes the earlier pull and dependency setup/npm work; it is not an isolated
download duration. Observations run after failed startup as well, when possible.
No raw logs or exception text are retained. A missing after marker leaves the
interval unknown; retain only observed evidence.

## Candidate Python bootstrap revision

User-supplied observation for branch commit
`85a6d1a161235711081b47f318194f08180db943`: run `48502086102`, candidate job
`148998694624` pulled the approved digest in approximately 67 seconds, completed
checkout/init, then failed before npm. `setup-python@v7` exposed host toolcache
Python `/__t/Python/3.12.16/x64` inside the Jammy container; its libpython required
`GLIBC_2.38`. The image could not satisfy that host binary, and the modified PATH
also prevented final evidence. This is a bootstrap incompatibility, not evidence
that Chromium or Firebase startup failed. These details were supplied by the
operator; this session did not fetch remote metadata or logs.

Only candidate interpreter provisioning changes. Baseline retains hosted
`setup-python@v7` with Python 3.12 and its identical pip command. Candidate skips
that action, prints its actual image Python version, and uses `/usr/bin/python3
-m venv "$RUNNER_TEMP/new5-python"` with the image's preinstalled python3-venv.
The venv installs exactly `loguru==0.7.3 PyYAML==6.0.3` with the existing bounded
pip options. Its bin directory supplies `python3` to the unchanged supervision
and startup commands. No host Python, glibc upgrade, apt step or image rebuild
is introduced. This venv is disposable and is not included in app caches.

Jammy's image Python is expected to be 3.10; the observed version is retained in
candidate `pythonBootstrap.version` alongside interpreter, route and bootstrap
step outcome, including when bootstrap fails. This differs from baseline's
configured 3.12 and must be reported as a comparison difference. Candidate final
evidence always invokes `/usr/bin/python3` directly using only stdlib, so venv
creation or pip failure cannot poison its interpreter route. Missing test results
remain an unsuccessful measurement, even if evidence retention succeeds.

Offline compatibility review covers the exact candidate chain:
`run-bounded-e2e.py`, `verify-startup-evidence.py`, `prebuilt-new5-evidence.py`,
and `prebuilt-new5-startup.py`, plus the UUID/completion snippets in
`run-e2e-startup.sh`. Their syntax supports Python 3.10; used APIs include
`datetime.fromisoformat` (3.7, with context Z normalized to +00:00),
`time.monotonic/time_ns`, pathlib, subprocess, POSIX signals and nonblocking
file descriptors. Linux subreaper supervision uses existing libc `prctl`, not a
3.12-specific Python API. Loguru is imported only for actual E2E supervision;
startup/verification/final evidence remain stdlib. The fixture checks both
routes, unchanged browser/Firebase commands, 3.10 syntax and final evidence with
an unusable PATH. The local interpreter is not the baked 3.10 runtime; actual
venv creation, pinned package installation/imports and supervision in this image
remain to be demonstrated by the next authorized pair.

Use a new unique namespace and a new paired dispatch on the revised source SHA;
do not retry run `48502086102` or combine its failed bootstrap with later results.
Keep `sourceCommit`, lockfile hashes, namespace and image provenance semantics
unchanged. A bootstrap failure stops before npm/startup/tests. Successful
bootstrap only permits later stages: image capability still requires the genuine
Chromium launch and Firebase readiness/startup gates, then complete new-5 results.
The approximately 67-second pull alone is not a successful candidate measurement.

## Smallest bounded sample and timing

Recommend two sequential dispatches on an unchanged branch SHA: one fresh
namespace for a cold pair, then the identical command/namespace once for a warm
pair, after both prior jobs and cache post-actions finish. Do not overlap runs:
the existing concurrency group cancels previous runs on the same ref. Do not
rerun only the failed variant or compare different attempts/commits. A failed
cold pair is diagnostic; stop and investigate rather than label its retry warm.

Confirm exact npm/tool cache misses for both cold variants and exact hits for
both warm variants; baseline browser cache must also match that classification.
This classification concerns these caches only; fresh hosted homes may still
require emulator JAR downloads in either pair. Compare the observed JAR markers.
Candidate always pays the immutable image pull on its fresh hosted runner.
OS/tool prewarming and image-layer service caching are not controllable; record
these limitations, rather than call a job warm based only on intent.

Artifacts retain only allowlisted measurement/runtime JSON and the existing
structured startup status plus the bounded before/after observation JSON. Command outcome fields are copied into measurement
JSON without exception text. No service logs, environment dump, raw Playwright report, console logs,
tokens or credentials are uploaded by the pilot. Counts, retry totals and the
actual first test timestamp are extracted from the existing Playwright JSON.
Startup status includes bounded retry intervals. Artifact absence after a pull
failure is a failed measurement, not missing data to exclude from the sample.

Container initialization/pull precedes all container steps. First-step timing
alone is insufficient. After a separately authorized run, capture job metadata
and artifacts for the **same run attempt**, without downloading logs:

```bash
# Set these explicitly to the observed dispatch, never select an unrelated run.
run_id=REPLACE_WITH_RUN_ID
attempt=1
gh api "repos/outliner-online/outliner/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100" > jobs.json
gh run download "$run_id" --repo outliner-online/outliner \
  --pattern "prebuilt-new5-*-$run_id-$attempt" --dir pilot-artifacts
python3 scripts/ci/summarize-prebuilt-new5.py --jobs jobs.json \
  --artifacts pilot-artifacts --expect cold > comparison.json
# Use --expect warm for the second dispatch, in a separate output directory.
```

The summarizer binds job/measurement run ID, attempt and SHA; verifies matched
source, lockfiles and namespace; and reports job start to actual first test,
result recording and job completion. This includes checkout, pull/init, setup,
readiness, all retries and post-actions as applicable. It exits unsuccessfully
for unmatched cache state, missing artifact, or any failed job. Job start excludes
queue time; workflow/guard wait can be reported separately. Retain runner image
name/version from GitHub's setup metadata (no full logs) with the result. Treat
the two pairs as preliminary feasibility/latency evidence, not significance or
permission to promote the environment.

## Runner and access requirements

Use fresh GitHub-hosted Ubuntu x64 runners with Docker/container-job support,
bash, Python bootstrap and compatible Actions runners for the existing action
versions. Candidate must support checkout/setup-node and its image-owned Python on its baked
Ubuntu/glibc, writable workspace/home, required native npm compilation libraries,
Java 21, Xvfb and Chromium runtime libraries. A missing requirement fails the job;
no automatic OS/browser repair is enabled for candidate. Both variants need
normal CI access to action downloads, npm, Firebase emulator downloads/cache,
and localhost listeners; baseline also needs its existing APT/browser sources.
No production credentials, environment selection or secrets are supplied.

Public anonymous digest pulls could not be proven with permitted offline reads,
so only candidate has `packages: read` plus `contents: read`, using the ephemeral
`github.token` in container credentials. Guard/baseline have only `contents: read`.
GHCR must already grant this repository's token read access; a denial is a failed
measurement. Do not change package/repository settings or substitute a PAT. If
anonymous access is separately proven later, removing candidate credentials and
packages permission is a separate bounded revision. No PR writes are requested
by pilot jobs; the existing ordinary workflow permissions are unchanged.

## Offline validation and handoff

Run the two offline test files sequentially:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_new5_pilot.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_new5_summary.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_new5_routes.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_new5_startup.py' -v
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/tests -p 'test_prebuilt_new5_python.py' -v
```

Also run shell syntax checks and Node syntax checks. Run
repository-pinned `dprint fmt` and actionlint if installed locally. This checkout
has no node_modules or actionlint, so formatting, TypeScript checks, build and
real E2E could not be performed without dependency acquisition. No external
checkout/environment was used for validation. The supplied run demonstrates dispatch, approved-digest pull, checkout and init
for the previous SHA. The revised bootstrap, image contents/build provenance,
remaining action compatibility, Chromium launch, emulators, exact cache reuse
and comparable end-to-end latency remain unproven.

Next-session prompt: Proceed sequentially. Review this branch-only pilot diff
and offline checks first. Keep the normal run script unchanged; inspect the
startup before/after JAR observations separately from pull and npm timing. Do not push, dispatch, merge, deploy or contact services
without new authorization. If authorized separately, make the files available
only on `dot/outliner-ci-prebuilt-new5-pilot`, use a new unique namespace for a fresh cold pair (never retry the failed run),
inspect safe bootstrap/version evidence and genuine browser/Firebase results, then run one matched warm pair on the identical SHA. Report failures
and timing including initialization/pull before considering any further work.
