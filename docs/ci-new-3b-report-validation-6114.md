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

## Historical evidence and remaining limits

The main observation (run `45624726603`, job `139243031968`) and pull-request
observation (run `45400874999`, job `138469989716`) both show successful setup
and startup, an unterminated `new-3b` test step, and the platform's outer job
deadline. Neither retained a wrapper status, Playwright report, command log,
last-test progress, process snapshot, or matching artifact. They establish the
outer deadline and are consistent with the reproduced blocking boundary, but
they do **not** establish that either incident supplied a FIFO or otherwise
entered this exact report-validation fault.

No additional repository-controlled fault on this entry point is demonstrated
by the available incident evidence. Distinguishing the remaining causes needs
a recurrence with the wrapper status/diagnostic stream, command log, report
file type and contents, last Playwright progress, and owned-process snapshot,
plus hosted-runner telemetry if the repository evidence does not identify the
blocking boundary. The correction therefore makes no claim that it explains
either historical incident and does not change unrelated shards or test
expectations.
