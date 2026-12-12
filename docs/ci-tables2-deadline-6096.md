# Chromium tables-2 outer deadline investigation (#6096)

## Finding

The retained native evidence places the unresolved boundary inside the
`Run E2E tests (tables-2)` step, after successful service readiness and before
any terminal test-step, supervisor-finalization or artifact step was recorded.
It does not identify a failing application test, prove that a signal reached the
supervisor, or prove that the runner was still able to execute cleanup.
No incident-specific repository correction is justified by this evidence.

This completes the conditional investigation requested in #6096. It does not
claim that the historical stall was repaired or that a later successful run
explains it. Preserve the existing non-success result and deployment gate.

## Exact native timeline

All times below are UTC. The source is the exact attempt-scoped
[jobs response](https://api.github.com/repos/outliner-online/outliner/actions/runs/47718541753/attempts/1/jobs?per_page=100)
for main push `8978638e3161af0137e918d69f78fbb897ac10ce`, run `47718541753`, attempt 1.

| Boundary                   | tables-2, job 146301164479                                     | tables-1 sibling, job 146301164507     |
| -------------------------- | -------------------------------------------------------------- | -------------------------------------- |
| Native job start           | December 6, 23:56:09                                           | December 6, 23:56:29                   |
| Dependency setup           | 23:56:23–23:57:40, success                                     | 23:56:38–23:57:46, success             |
| Server build               | 23:57:40–23:57:45, success                                     | 23:57:46–23:57:55, success             |
| Service startup/readiness  | 23:57:45–23:58:06, success                                     | 23:57:55–23:58:23, success             |
| Native test step           | Started 23:58:06; still `in_progress`, no completion timestamp | 23:58:23–December 7, 00:11:06, success |
| Native job end             | December 7, 00:51:10, cancelled                                | December 7, 00:12:11, success          |
| Status/artifact/post steps | Still pending, no terminal observations                        | Completed successfully                 |

The [tables-2 check annotation](https://github.com/outliner-online/outliner/actions/runs/47718541753/job/146301164479)
states that the 45-minute maximum execution time was exceeded. The reported
job timestamps span 55 minutes 1 second, so they must not be used to infer that
the runner enforced the configured deadline at an exact local-clock instant.
The [sibling](https://github.com/outliner-online/outliner/actions/runs/47718541753/job/146301164507)
shows that a comparable ordinary shard could complete; it does not identify the
missing inner termination event in tables-2.

The tables-2 log download still returned `BlobNotFound` on December 12. Its
current artifact list contains no tables artifact, including the successful
sibling's former artifact. The workflow retains those artifacts for two days;
the current absence is not proof that nothing was uploaded at incident time.
No last executed test, successful cleanup, report type or runner liveness is
inferred from missing bytes.

## Shipped command and independent gates

At the incident commit, `.github/workflows/ci-test-e2e.yml` already configured
45 minutes for the job, 23 minutes for its test step, and a direct `exec` into
`scripts/ci/run-bounded-e2e.py` for the tables branch. The command budget was
1,200 seconds, the execution-context-relative budget 1,320 seconds, and the
cleanup grace 10 seconds. Its actual selection was the unchanged npm test
entry with `--project=tables --shard=2/2`.

The supervisor owns descendant cleanup, signal handling, report validation and
terminal status while it can execute. GitHub owns dispatch, runner liveness,
step/job deadline delivery and final job-state publication. The native record
does not reveal which of these failed to make progress. An outer cancellation
is not evidence that the repository's inner deadline fired successfully.

The [new-2 gate](https://github.com/outliner-online/outliner/actions/runs/47718541753/job/146321537459)
received `E2E_RESULT=cancelled`, `COLLECTION_RESULT=success` and exited 1.
The [new-3 gate](https://github.com/outliner-online/outliner/actions/runs/47718541753/job/146321537476)
received `E2E_RESULT=cancelled` and exited 1. These are correct downstream
rejections, not additional independent test failures.
[Deploy](https://github.com/outliner-online/outliner/actions/runs/47725169759)
was skipped for the same commit.

## Current verification and recovery ownership

The existing `test_bounded_e2e_playwright.py` tables-2 controls execute the actual
Playwright CLI with the shard arguments extracted from the production workflow.
The successful, assertion-failure, deadline and premature-worker-exit controls
verify exit/status, retained attachments and exclusion of the other shard. These
four controls passed with the real Playwright CLI on December 12, 2026. The
controls are suitable for checking repository behavior on a live runner; they
cannot reproduce a dead or descheduled runner or recover absent historical logs.

PR #6126 independently hardened shared report validation against non-regular
files. That correction also reaches tables, but no retained incident evidence
shows that tables-2 produced a FIFO or another special file. Do not reattribute
this incident to that demonstrated but separately discovered boundary.

For recurrence, first retain the native run/attempt and check annotation, then
compare the last `*.supervisor.jsonl` event, command status and Playwright report
if available. If the supervisor records an actionable repository stall, make a
focused correction with a matched controlled reproduction. If native finalization
and all inner evidence again disappear, GitHub hosted-runner/control-plane
support owns the missing runner/signal evidence. Repository maintainers own
preserving the failed checks and deciding any existing authorized recovery;
this investigation does not broaden automatic rerun eligibility or request an
incident rerun.
