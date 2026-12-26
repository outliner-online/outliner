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
under `/tmp` that is removed on release or failed preparation. Keep the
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
Cooperating reviews under the same worker user claim each candidate loopback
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
