# Chromium `new-3b` report-validation diagnosis (#6114)

## Entry-point trace

The Chromium matrix schedules `new-3b` in `.github/workflows/ci-test-e2e.yml`.
After the shared startup command and its evidence verifier succeed, the shipped
test-step branch uses `exec` to replace Bash with
`scripts/ci/run-bounded-e2e.py`. The supervisor limits the child command to
1,200 seconds within a 1,320-second job budget, records command output and
process diagnostics, terminates owned descendants on timeout or cancellation,
and validates the fresh Playwright JSON report only after a zero child exit.
It publishes `passed` only after that validation; nonzero exits, invalid
reports, timeout, cancellation, and supervisor errors retain nonzero outcomes.

## Demonstrated repository fault and correction

The production-path fixture in
`scripts/tests/test_bounded_e2e_watchdog.py` substitutes only the workflow's
child command and scaled budgets, preserving the shipped `new-3b` Bash branch,
startup verifier, direct `exec`, and supervisor. A successful fixture child
can create a FIFO at the configured report path without opening it for writing.
The former `Path.read_text()` validation then opened that FIFO with a blocking
read after the child had exited. Because report validation ran synchronously,
the supervisor could not process its own deadline or signal flags and remained
`running`/`validating_report` until the emulated outer runner killed it.

Report validation now opens the path nonblocking, verifies the opened object is
a regular file, and reads one finite snapshot from that descriptor. A FIFO or
other special file is therefore an invalid report and produces terminal
`supervisor_failed` status and exit 125 inside the supervisor bound. A fresh,
complete success report still produces `passed` only after its cases and
attachments validate; a nonzero child retains its original failure exit.
Existing focused supervisor tests also cover missing, empty, stale, skipped,
expected-failure, incomplete, and missing-attachment reports, as well as
command timeout and cancellation, without allowing any of them to pass.

## Issue #6114 observations and remaining limits

The named main observation is attempt 1 of [run `48021314515`, job
`147323951685`](https://github.com/outliner-online/outliner/actions/runs/48021314515/job/147323951685)
on `main` head `00fab429e4857c04f275827eadc63af23490d94e`. Startup completed successfully
at 08:41:41 UTC on December 8, 2026. The `new-3b` test step then remained
`in_progress` without a completion timestamp until the hosted job was cancelled
at 09:34:26 UTC; all evidence publication and post-action steps remained
pending.

The named pull-request observation is attempt 1 of [run `48074196811`, job
`147509354118`](https://github.com/outliner-online/outliner/actions/runs/48074196811/job/147509354118)
for PR #6111 head `ac0b49f1d0ba28a4955170e2dfb53ad55654dc9d`. Startup completed successfully
at 13:58:02 UTC on December 8, 2026. Its `new-3b` test step likewise remained
`in_progress` without a completion timestamp until cancellation at 14:50:56
UTC, leaving evidence publication and post-actions pending.

Attempt 2 of the same main run provides a positive same-SHA control: [job
`147355350086`](https://github.com/outliner-online/outliner/actions/runs/48021314515/job/147355350086)
ran `new-3b` successfully on `00fab429e4857c04f275827eadc63af23490d94e`.
Startup completed at 09:36:46 UTC, the test step completed at 09:47:30 UTC,
and status recording, artifact upload, and post-actions all reached successful
terminal results. That control shows the selection could complete on the same
revision; it does not identify what blocked attempt 1 or the PR job.

Neither cancelled job retained a wrapper status, Playwright report, command
log, last-test progress, process snapshot, or matching artifact. The job
records establish only the last observable workflow stage and cancellation
boundary. They do **not** establish that either incident supplied a FIFO or
otherwise entered the reproduced report-validation fault.

Earlier cancelled `new-3b` observations in runs `45624726603` and
`45400874999` show the same coarse workflow boundary, but are not substituted
for the issue's named December 8 event pair or same-SHA control.

No additional repository-controlled fault on this entry point is demonstrated
by the available incident evidence. Distinguishing the remaining causes needs
a recurrence with the wrapper status/diagnostic stream, command log, report
file type and contents, last Playwright progress, and owned-process snapshot,
plus hosted-runner telemetry if the repository evidence does not identify the
blocking boundary. The correction therefore makes no claim that it explains
either historical incident and does not change unrelated shards or test
expectations.
