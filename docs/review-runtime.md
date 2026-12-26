# External review test runtime

An authorized runner can prepare a private Outliner runtime on Linux with
`node scripts/review-runtime.mjs prepare` from the product checkout. Use Node.js
22 or newer, Java 21 or newer, the Firebase CLI version in
`.firebase-tools-version` on PATH, and locked dependencies in
`client/`, `server/`, and `functions/` (`npm ci` in each). Build the server
with `npm run --prefix server build`. Install Playwright Chromium with
`client/node_modules/.bin/playwright install chromium` or set
`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to an absolute executable path.
Provide its normal system libraries. Prewarm the Firebase emulator cache
with `firebase setup:emulators:firestore` and `firebase setup:emulators:storage`.
An existing cache can be selected with `FIREBASE_EMULATORS_PATH`.

Successful preparation exits zero and writes one JSON object to stdout with
`version: 1`, `status: "ready"`, the Firebase `project`, and runtime
`endpoints`. The `server` and `undo` objects each contain `command`, `args`,
`cwd`, and an `env` overlay. Execute the command with that argv and working
directory and apply the overlay after the runner's environment. Each writes
its native JSON test report to the path in `report`. Treat the exit codes and reports as the
test outcomes. The `release` object uses the same invocation format with no
environment overlay. Invoke it in a finally block after the tests complete.
Preparation failure exits nonzero and reports diagnostics on stderr.

Each invocation prepares its own checkout-local temporary workspace and
loopback services. Firebase worker sockets use a private, short directory
under the assigned scratch leaf or, for standalone runs, under `/tmp`.
Release and failed preparation remove the private directory. Keep the
checkout and built prerequisites available until
release. The release command waits for that runtime's cleanup. A direct
release checks the originally published pathname with the supervisor. A
caller holding the original directory open can pass its inherited
`/proc/self/fd/N` path, which checks the directory identity instead. Use the
descriptor form when a pathname could be reused by another runtime prepared at
that exact name. The supervisor pins the workspace and Firebase IPC directories
and rejects cleanup if their entries have moved or been replaced. Keep the
workspace at its original path until release finishes. A runtime's directory and endpoints should be
treated as worker-local test resources.
Standalone reviews under the same worker user claim each candidate loopback
port in a private per-user directory under `/tmp` before probing that port.
The claim lasts through probe handoff and service cleanup. If a process outside the provider takes a port,
service startup still fails normally. Abrupt termination of the supervisor
can leave claims behind.
Run the focused port handoff test with
`node --test scripts/tests/review-runtime-ports.test.mjs`.
Run the concurrent isolation and failure regression with
`node --test scripts/tests/review-runtime.test.mjs`. It prepares both healthy
runtimes and a failing preparation in a deeply nested checkout, then reruns
the surviving runtime's declared tests after releasing its peer.

## Supervised review scratch

The authorized runner admits the exact source revision and assigns one
exclusive worker slot and private directory for the entire invocation.
It passes all three inputs to the same v1 entry point.

| Input                          | Required value                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `AUTO_CODER_REVIEW_SCRATCH`    | Existing canonical absolute directory owned by this user, mode 0700, at most 48 filesystem bytes |
| `AUTO_CODER_REVIEW_SLOT`       | Decimal slot from 0 through 15                                                                   |
| `AUTO_CODER_REVIEW_SLOT_COUNT` | `16`                                                                                             |

The readiness record adds `"scratch": {"path": "<assigned leaf>", "slot": 0, "slots": 16}`
with the actual path and integer assignment. These inputs stay out of the
test overlays. An incomplete or invalid assignment fails preparation. Omitting
all three preserves standalone v1 behavior. Use one allocation mode and one
slot authority across a worker.

Outliner selects loopback ports from 49152 through 65535 with
`port % 16 == slot`. Preparations in one slot share the same leaf and claim
each numeric directory before probing TCP. Claims survive handoff until
service cleanup. Firebase uses a fresh `outliner-review-ipc-XXXXXX` child
directly in the leaf. The longest worker socket path is 106 bytes. The CLI
discovers Functions through a private manifest instead of opening an extra
discovery port. The runner owns the leaf and any other contents. A cleanup
failure must fail release and leave the slot unavailable.

For a product-only regression on an isolated development runner, set
`OUTLINER_REVIEW_TEST_POOL` to a short, authorized directory (at most 37
bytes) and run `node --test --test-reporter=spec scripts/tests/review-runtime.test.mjs`.
This test-only setting creates three fresh leaves for slots 0, 15 and 7.
Leave it unset under a real grant. The deep checkout, barrier and focused
fixtures use the runner's `TMPDIR`. The regression checks real worker sockets,
live listeners, native reports, surviving data and teardown. It does not
exercise controller admission or establish a review verdict.
