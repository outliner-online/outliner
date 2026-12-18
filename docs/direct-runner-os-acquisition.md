# Direct-runner OS acquisition

The direct-runner composite action calls `scripts/setup-direct-runner-os.sh`.
Its strict mode is confined to that invocation; local `setup.sh` keeps its
existing degraded behavior. The required utility, Chromium library and Canvas
package arrays are unchanged. APT signature verification and configured sources
remain enabled and unchanged.

The aggregate budget is **600 seconds**, comprising 595 seconds of work and
at most 5 seconds for TERM-to-KILL escalation of the command process group.
GNU `timeout` supervises the entire worker, including Java/version checks,
source refresh, all APT retries, dpkg repair, required-package verification,
the locked local Playwright CLI's `install-deps`, browser installation and
Firefox's existing launch check. This is below the unchanged 30-minute E2E job
timeout. `E2E_OS_BUDGET_SECONDS` can shorten the budget (6–600 seconds), never
extend it. It bounds this setup stage; earlier npm/cache steps can still consume
job time and an enclosing cancellation is not a successful setup.

The entrypoint creates one Linux `CLOCK_MONOTONIC` deadline in milliseconds.
The privileged wrapper reads the same clock after sudo and the Ubuntu acquisition
consumer uses it for validation and all stage/fallback allowances. Wall time is
only diagnostic: clock corrections cannot extend or expire the work allowance.
The wrapper rejects missing/malformed and over-maximum inputs before starting a
privileged command; elapsed time at every transition reduces the original budget.

Each privileged acquisition also starts a root-owned `timeout` **inside** the
sudo boundary, using the remaining work deadline and a two-second kill grace.
The locked Playwright dependency CLI runs inside that supervisor; browser
downloads and execution retain the runner's user and cache. This prevents a
privileged acquisition from keeping the action's `tee` pipeline open after the
unprivileged worker times out. The inner grace fits within the outer five-second
grace; neither the aggregate budget nor the job timeout is increased.

Source refresh uses `APT::Update::Error-Mode=any` so a partial index refresh
cannot conceal an unavailable source. Diagnostics are visible in the existing
`job_logs/setup-browser-<browser>.log`. Every result includes the last stage,
actual exit status and elapsed seconds; 124/137 identify timeout outcomes.
Required packages must have `install ok installed` status, including installed
providers for Ubuntu's renamed t64 packages. Browser caches do not waive these
checks or Playwright dependency installation. Strict Chromium setup uses the
locked local CLI and cannot fall back to a different preinstalled revision.
No service/test readiness is reached after a failed setup step.

For the supported ranked Ubuntu mirror profile, the downloader distinguishes a
confirmed archive outage from an unknown acquisition failure. It reports
`runner-setup archive-unavailable` with the failing fallback stage only after
the primary package transfer has produced eligible transport evidence and the
configured authenticated fallback has explicitly returned a 502/503 service
response. Timeouts, DNS/connectivity errors, authentication or signature
failures, package/configuration errors, and errors from another source retain
their native context and do not receive the archive-unavailable classification.
A successful native simulation against the fresh private fallback lists also
prevents that classification: a signed base index alone can satisfy every
missing required package while the updates pocket refuses service. This check
does not turn a strict partial update into success or permit installation.
The isolated base-only control removes lsof and its cached bytes, proves its
nonempty required transaction using only the signed base source, and retains
the real updates-only 503 with native exit 100. A separate total-loss control
still requires the confirmed-outage label.
For other authenticated source layouts, strict setup first refreshes indices
and checks APT's enabled acquired index targets. If required packages are
missing and there is no signed Ubuntu `Packages` index, setup reports the
`legacy-ubuntu-index-preflight` archive-unavailable stage before any install or
dpkg repair. A usable Ubuntu index preserves the existing legacy acquisition.

## Independent regression

The fast offline deadline regressions for #5971 run through copied production
entrypoint/wrapper/CLI code, with test-only OS, SDK and APT command adapters:

```sh
python3 -m unittest discover -s scripts/tests -p 'test_ubuntu_mirror*.py' -v
```

Independent child markers establish acquisition and fallback while wall time
changes in both directions. They also check spent privilege/stage time, invalid
inputs, native watchdog failure and child cleanup. Where `/usr/bin/sudo` exists,
the fixture uses real privilege escalation and checks the acquisition UID;
`APT_DEADLINE_REAL_SUDO=1` requires that path explicitly in a disposable nonroot
container. The adapter path on hosts without sudo does not prove UID escalation.
These fixtures do not establish package authenticity or browser readiness; the
real OS/browser suite below and normal E2E CI remain required.

With root/test npm dependencies installed and Docker control available, run:

```sh
bash scripts/run-env-tests.sh --isolated env-direct-runner-os-acquisition-5921b0ad.spec.ts
```

This mode does not run host setup. Tests build an Ubuntu 26.04 harness, then run
the production entrypoint in fresh disposable containers, mounting this checkout
read-only. Real authenticated Ubuntu packages and a real headless Chromium
page assertion establish success. Container-local refused and slow HTTP sources
exercise failure and the 15-second test budget. The harness independently
measures elapsed time and process status, rejects its own outer timeout, and
checks stage/source diagnostics. A warm browser cache plus a removed required
package and a real successful download-only APT command must still fail the
production package verifier. No package manager commands are mocked and no
host package/source/network state changes. Docker absence is a failed prerequisite,
not a skipped or passing regression.

Additional real nonroot cases exercise passwordless sudo, the locked Firefox
and its runner-owned cache. A signed Ubuntu metadata proxy stalls a genuine
Firefox-only dependency download after the real Playwright dependency phase
begins and its metadata update completes. An independent observer measures
the actual setup-plus-`tee` pipeline exit, verifies that root acquisition
processes and their source connections end, and rejects its own watchdog as
success. Proxy warmup occurs before the measured negative acquisition. Managed
environments can supply their trusted CA through `NODE_EXTRA_CA_CERTS`; TLS and
APT signature checks remain enabled.

## Incident evidence and publication validation

The retained incident is run **43026891337**, core-3 job **130548244153**,
merge SHA `bc6a7565a77c25a45fddf801f8b075b844d453b4`: APT reported resolution
failures for azure.archive.ubuntu.com, archive.ubuntu.com and
security.ubuntu.com before cancellation. OS acquisition continued and browser,
service and test execution had not begun. PR #5920's manifest/lockfile-only
changes do not establish a cause for that OS acquisition failure. The evidence
does not distinguish runner resolution/network conditions from package-service
conditions; neither fallback success nor a later successful rerun proves causality.

A separate reproduced deadline violation occurred in run **44203816431**,
Firefox-selection-new job **134465542228**, tested merge checkout
`f6038ba0721c265c89ff479808180b3c10e09203` with repair head
`2893f8389dd71a00ad5bc0abb78302fa9cd2ae74`. Setup reported exit 124 at
595 seconds, but APT acquisition and the action's output pipeline continued
until approximately 738 seconds. Tests correctly remained unstarted. This
establishes a deadline violation; the log does not contain process identities
that would uniquely establish which signal or privilege boundary failed.

Before acceptance, run normal direct-runner CI at the **exact final repair SHA**
and retain its run/job URLs and setup/browser/test logs, including actual affected
E2E test execution/results. Record cancellation, unavailable Docker, unavailable
CI publication or unexecuted tests explicitly. Local shell/static checks and
isolated regression success cannot substitute for that evidence. This repair
must not be reported as completing the Issue before that validation is available.

## CI routing

The independent hosted acquisition and fixture controls live in
[`ci-infrastructure.yml`](../.github/workflows/ci-infrastructure.yml), alongside
the isolated artifact and runner-recovery controls. The normal E2E workflow
still performs the real direct-runner setup and executes its full browser
matrix. PR and push CI run the independent controls when the complete Git tree
comparison shows a related change or cannot establish that the change is
unrelated. Corrected-head dispatches use the validated PR context. The standalone
infrastructure workflow runs daily and can also be dispatched manually. No
scenario, deadline, readiness check, or negative control is removed.

### Hosted exercise evidence

The exercise step checks its four selections against the fixture's
[profile manifest](../scripts/tests/fixtures/direct-runner-os/groups.json).
The groups select 9, 8, 5 and 5 cases. Group 2 also requires all three signed
Microsoft admission controls. The supervisor requires one fresh create,
start, expected Docker exit and completed assertion callback per case, plus
a zero Vitest process exit per group. A rejected request can be the expected
native outcome of a passing control.

Only the adjacent group 1 total-failure and partial-fallback controls run
concurrently within a group. Both deliberately stall the first package
download under its original 150-second supervisor. They use separate
containers and clocks. The shared provisioning deadline still covers every
create. Compare the Buildx evidence timestamps (monotonic nanoseconds) and
group elapsed milliseconds on the same source and cache conditions.

The supervisor streams sanitized progress and retains per-group logs under
`job_logs/direct-runner-os-regression-*.log`. Fixed reason codes distinguish
fixture admission failures, exit 80 causes and assertion families. The supervisor
rejects unknown reasons and checks expected refusals against their scenario.
Raw process output and assertion payloads stay out of the logs.
On interrupt it records the
unfinished scenarios and latest observed phases before terminating worker
process groups and reclaiming containers by the invocation's unique label.
The workflow shell tests in `scripts/tests/test_ubuntu_mirror_groups.py`
exercise controlled consumers. Hosted Docker and browser evidence remains
necessary to assess the timing change.

### Prepared fixture inputs and timed controls

The fixture image has a separate provisioning stage for the three observed-layout
controls and the warm Chromium missing-package control. That stage uses native,
authenticated APT acquisition to record the exact package contract, acquired
indices, and package bytes, and installs the lockfile-matching Playwright browsers.
Both browser engines must execute a real headless page assertion before the
prepared input manifest is written. The final harness retains its original clean
package state; the prepared inputs live outside its ordinary APT and browser
caches, so the other acquisition scenarios remain independent.

The affected controls verify the package/browser bytes and source-contract hashes,
then install their prerequisites through native `apt-get --no-download` with the
prepared package lists and cache. The old public warm-up resource is deliberately
made unavailable and native strict `apt-get update` must report exit 100 through
the closed transport before offline preparation starts. No successful live index
refresh or browser download is needed at that
boundary. Each observed-layout control removes `lsof` and all prepared/cached
`lsof` package bytes before exercising the real source route. Missing or modified
prepared evidence exits 80 as fixture provisioning failure before any scenario
verdict. The independent failed-image-build control still runs.

The Chromium missing-package control launches its matching prepared executable
and completes a page operation before removing `lsof` or emitting
`MISSING_DEPENDENCY_CONTROL`. It then retains the real APT installation and
post-transaction dpkg removal, and must exit 1 at `verify-required-packages`.
A separate native control leaves the browser cache directory present but makes
that exact Chromium executable unusable. It must fail preparation, without a
replacement download, before the missing-package marker.

### Microsoft controls and public index latency

The Microsoft 403 control keeps its separate native warm-up, installed-provider
and transaction proof. After that fresh authenticated warm-up it snapshots the
original signed Ubuntu InRelease files and their exact compressed/decompressed
Packages bytes, verifying the native keyring signatures and signed SHA256 entries. The
three timed phases use local HTTP/HTTPS replay with no upstream connection; their
source names, suites, keyring and native APT signature/resolution checks remain
unchanged. HTTPS uses a fixture certificate trusted only inside the disposable
container. The replay serves only those verified bytes and the natively resolved
`lsof` package. Live public index access is disabled during the timed phases.
Both refusal outcomes and the unrelated-source Firefox launch remain mandatory;
a timeout or missing specific refusal evidence cannot satisfy a control.

### Nonroot installation evidence for #6194

The reported main run timed out during nonroot package installation. The
available baseline does not identify a failing package or mirror. On
`8fccd87a347d34b997348039d10aef869e6cf27e`, the default source layout takes
the strict update and Ubuntu index preflight path. Missing utilities trigger
a public APT install with up to three invocations, each allowing three fetch
retries under one setup deadline. Public transfer latency is a hypothesis.

Group 2 now also requires `nonroot-unavailable` whenever it selects
`nonroot-success`. Each uses a fresh container and the signed Ubuntu replay
to remove public APT transfers from the timed transaction. The fixture
discards planning lists and cached archives before the runner invokes setup.
APT checks the signed indexes and package hashes again. Elapsed phase records
distinguish the Ubuntu index, the replay's lsof response (200 or 503), dpkg
configuration, verification and browser readiness. The 503 control requires
native exit 100, no readiness and rejection by the acquisition gate.

The first action checks out the explicit pull request head only for a
same-repository PR. Fork PRs and other events use `github.sha` and run the
same groups and gate. Their `DEFAULT_SOURCE_START` and `DEFAULT_SOURCE_PASS`
records cannot attest a standalone PR head.

Run the focused suite from a Git checkout with a resolvable HEAD, Python 3,
Node.js and the locked Vitest dev dependencies. The offline privilege adapter
exercises the command boundary without invoking host sudo.

```sh
npm ci --prefix scripts/tests --include=dev --no-audit --no-fund
APT_DEADLINE_REAL_SUDO=0 python3 -m unittest discover -s scripts/tests -p 'test_ubuntu_mirror*.py' -v
```

The hosted comparison is pending. Retain the same-repository exercise step's matching
`AC_TEST_START` and `AC_TEST_PASS` head, run and attempt, all 27 assertion
outcomes, four additional controls, group exits and cleanup result. Compare
native exits and elapsed times separately from assertion results. A pass
cannot establish the cause of the earlier timeout.
