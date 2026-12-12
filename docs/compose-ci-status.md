# Compose CI status

The `On-premises Compose` workflow publishes `report.json` in the
`compose-ci-status-<run_id>-<run_attempt>` artifact. Schema
`outliner.compose-ci/v1` distinguishes required setup from the production
Compose suite. This is diagnostic evidence, not an alternative job conclusion.
The production Compose script, browser/recovery assertions and zero Playwright
retries remain in place. No Release, Beta or controller changes are included.

## Locked browser setup (#6136)

After both `npm ci` steps, `scripts/ci/compose-browser.cjs` uses the client
lockfile's Playwright CLI to install Chromium with `--no-shell` in the job's
private browser directory. This operation uses Playwright's browser download,
not the runner's APT package sources. It neither edits the host sources nor
refreshes indexes, retries a failed refresh, bypasses signature checks or
assumes every runner already has compatible libraries. No Microsoft package
is selected for this operation.

The entry checks SDK versions against the lockfile, the executable's canonical
path against the locked Chromium revision, and the running browser version
against the SDK descriptor. It launches the full executable headlessly and
reads a real page. Only then does it publish the executable path to the suite.
A missing binary, incompatible host or failed probe stops setup. The suite
requires this output, passes the exact same path to Playwright, and logs the
real browser process launch via `pw:browser`. The readiness page never counts
as the recovery test. The reporter requires a passed recovery case in addition
to the ordered markers and Playwright's final status; a skipped suite following
successful setup fails finalization.

On Linux with Node 22, OpenSSL, APT and the installed client dependencies,
run the same setup and native controls in a fresh directory:

```sh
set -eu
export PLAYWRIGHT_BROWSERS_PATH="$(mktemp -d)"
export GITHUB_OUTPUT="$(mktemp)"
node scripts/ci/compose-browser.cjs
node --test scripts/tests/env-compose-ci-browser-e192bb04.test.cjs
```

The controls route a real `apt-get update` to a loopback HTTPS fixture using
only temporary APT configuration, state and TLS trust. They require the exact
Microsoft Ubuntu 26.04 InRelease request, HTTP 403 and exit 100, then execute
the same browser entry with that refusal still active and the locked browser
available. No additional APT request is permitted. Two partial installation
controls leave only cache markers and either no Chrome executable or one that
exits 42. Both must produce setup failures without a browser handoff. These
controls run in `browser_dependencies` before the ordinary hosted suite. For
acceptance, retain that suite's actual launch and recovery result alongside its
native run, attempt, job, tested merge SHA and distinct PR head SHA.

## Evidence and interpretation

The publisher runs with `always()` and uses GitHub's native step **outcome**,
not a parsed log message. It runs inline with the runner's Python, including
when checkout, Node setup or npm installation failed. Each required step has a
stable ID. The first non-successful step identifies the interrupted stage;
`step_outcomes` retains the other required steps. The status and upload steps
also have stable IDs (`status`, `publish_status`) in native job metadata.

The suite writes a bounded ordered sequence into a private runner-temp path:
`suite-entry`, `intentional-config-fixtures`, `compose-build`, `compose-startup`,
`runtime-checks`, `browser-runner`, `test-begin`, `post-browser-audit`, `complete`.
A marker precedes the work it identifies. Thus a last marker names the command
or checks that were in progress, not a root cause. Configuration refusal
fixtures and egress calibration are part of the real suite, not install errors.
The Playwright reporter records `test-begin` at `onTestBegin` (before test hooks)
and its fixed `onEnd` status. It never parses test output, error text or HTTP
responses. `failed` proves a Playwright failure was reported; it alone does not
prove whether an application assertion, fixture or browser infrastructure was
the cause. `timedout` and `interrupted` never imply a retryable cause.

`suite_reached` and `test_execution` are `started`, `not-started` or `unknown`.
A browser-runner entry without the reporter notification leaves actual test
execution unknown. An ordinary setup failure followed by a native skipped suite proves
`not-started`. A suite failure with absent progress is `unknown`. Cancellation
without progress remains unknown for execution, with a cancelled outcome when
native metadata supplies it. A successful suite shell entry requires the full
ordered sequence and Playwright's passed result. Incomplete, shifted, oversized
or missing evidence cannot produce a successful report; a claimed successful
suite with incomplete evidence also fails the status step. Post-browser audit
failure remains a suite failure even when Playwright reported passed.

Only the structured report is uploaded: no logs, traces, passwords, environment
dump, request URLs or test text. Phase and result files are local inputs, not
artifact contents. The trace allowlist includes repository, run ID, attempt,
job key, workflow ref/SHA, tested SHA, PR head SHA, event and runner name. Values
are capped at 512 characters. The runner does not expose a numeric job ID to
this entry. Consumers must resolve it from native Actions jobs metadata using
repository/run ID/attempt and job key; they must not invent it. For PR runs,
tested `sha` can be the merge SHA while `head_sha` identifies the PR head.

## Consumer and retry contract

A consumer must verify repository, workflow path and trusted workflow revision,
run ID, attempt, numeric job ID and head SHA against native Actions metadata.
Bind the artifact to that exact run/attempt and successful `status` and
`publish_status` steps. A report saying success cannot override a failed,
cancelled or incomplete native job. Upload failure is a publication failure,
not an eligible setup interruption. Cancellation, runner death or a hard timeout
may prevent both finalization and upload despite `always()`. In that case the
native cancellation/failure and absent artifact mean cancellation or unknown,
never green and never verified retryable setup. Missing outcomes, unexpected
provenance and malformed or unrecognized schemas likewise require unknown.

`retry.eligible` is explicitly false in v1. The stable reason is
`no-authoritative-external-fetch-oracle`; `max_setup_retries: 1` is the ceiling
for a future eligible setup recovery, not a retry request or an executed retry.
No retry is performed here, and Auto-Coder's repeat mechanism is unchanged.
The installed Playwright command returns an aggregate failure, not structured
APT origin/cause evidence. Its failure is therefore
`browser-dependency-command-failed-cause-unverified`. Generic exit 100, arbitrary
stdout, any 403, an early failure, a test fixture refusal or an unexplained
timeout cannot authorize retries.

A future separately owned oracle must bind an actual package-manager fetch
failure to the fixed installer invocation, installed package/source provenance
and the expected upstream index origin and response. It must distinguish the
specific external Microsoft index refusal from dependency/version/lockfile or
configuration failures and unknown hosts. That oracle and controller-side
metadata/artifact verification are **not wired here**. Only after affirmative
verification may a controller permit at most one retry of the fixed failed
setup command; it must never re-execute the suite after an assertion failure.
Persistent inability must retain a failed report/job. The locked browser path
above does not require an APT retry or a change to that contract.

## Incident and verification limits

The supplied incident record identifies PR #6127 head
`63cb5e09985d841c4d366aa358b9b2f11f2fd87c`, workflow
`.github/workflows/ci-onprem.yml`, run `48918899043`, attempt `1`, numeric job
`150452810074`. npm installs succeeded; `npx playwright install --with-deps
chromium` failed with package-manager exit 100 when the unrelated external
Microsoft APT InRelease fetch returned HTTP 403. The real production Compose
browser/recovery suite did not run. This identifies the external package-fetch
stage, not a GitHub outage or an application regression. Run `48915939779`
passed at an earlier head with the same workflow and lockfiles; that does not
establish that the incident head passed. These historical facts come from the
provided incident record, not from a new live reproduction or this v1 oracle.

Run the offline contract with:

```sh
node --test scripts/tests/env-compose-ci-status-7e41c9a2.test.cjs
```

It runs before installs in the owned workflow and needs only Node and Python.
It executes the production inline Python publisher with synthetic native step
outcomes, reads the actual registered report path and exercises the real marker
and reporter modules. It checks setup versus fixture/runtime/test failure,
missing/shifted progress, fixed Playwright results, cancellation, artifact path
binding and absence of failure masking. It performs no network access, Docker
execution, generated command execution or live fault injection. Upload action
execution, GitHub expression evaluation, numeric job resolution, exact Actions
behavior, the real Playwright reporter lifecycle and the full production suite
require independent draft-PR Actions verification. Static checks cannot prove
those integrations.
