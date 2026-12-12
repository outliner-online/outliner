# Standalone Schedule Hosting contract (#5945)

Run `bash scripts/test-schedule-page-hosting.sh` from the repository root with the
locked root/client/Functions dependencies, Node 22 and the pinned Firebase CLI.
The static fixture mounts the actual `/schedule` page component, reloads through
Hosting's SPA fallback and restores a real SDK emulator session. There is no
SvelteKit server/proxy. All data/users are private fixtures in the isolated
`demo-schedule-contract` Auth/Firestore/Functions/Hosting emulators.

The canonical `scripts/test.sh` runs the dedicated real-boundary spec using
`playwright.schedule-page-hosting.config.ts`, then the existing intercepted visual
spec separately. Only the former proves Hosting-to-Function integration. Known and
empty results require an issued authenticated JSON response and unchanged stored
state before rendering is accepted. Missing and invalid body credentials reach
the actual Function and are rejected distinctly; real Hosting HTML cannot satisfy
the successful-read oracle. A pre-existing private emulator email/password user
is seeded only for the legacy visual spec. No token value is exported by fixtures.
The dedicated Schedule Hosting workflow executes this private fixture in CI;
normal application shards retain their existing fixture configuration. This is
nonproduction evidence, not Google popup or deployed authenticated API proof.

## Browser runtime

CI runs inside the public, digest-pinned official Playwright Python image
`mcr.microsoft.com/playwright/python:v1.65.2-jammy@sha256:46f326bfdc573a03f8502f45190077ab6b96ebd44b2b74550a570c22c5b045a0`,
which supplies Chromium's Ubuntu libraries independently of this job. This is
the Linux amd64 manifest of the official `v1.65.2-jammy` index
`sha256:7e9810288d8bc47548fa6f73da3734396788e55caa84c9f6b415b56e06018827`.
The [official Dockerfile](https://github.com/microsoft/playwright-python/blob/v1.65.2/utils/docker/Dockerfile.jammy)
bakes Python and the matching browsers into Ubuntu 22.04. The Python variant
also supplies the regression harness interpreter; the existing setup actions
still select Node.js 22 and Temurin Java 21 for this checkout. Anonymous manifest,
configuration, and layer access were verified, so this workflow retains only
`contents: read` and uses no registry credentials or additional package permission. The job downloads only
the Chromium revision locked by `client/package-lock.json` into
`PLAYWRIGHT_BROWSERS_PATH`; its controlled resolver probe cannot reach the real
package manager, so no Ubuntu packages are installed by the job.

The CI setup calls Playwright's real `install-deps chromium` resolver with a
controlled `apt-get` replacement that records the attempted Ubuntu resolution
and exits nonzero without changing the runner. That expected failure is
non-authoritative: setup continues to the locked browser acquisition, real
headless launch verification and isolated Hosting/Functions contract. This
keeps the dependency-failure path exercised by the actual workflow rather than
only by a helper test. The workflow invokes
`scripts/run-schedule-page-hosting-job.sh` for this entire sequence, so the
resolver failure, verified browser, and contract share one fail-fast entry
boundary.

Before any emulator or contract command starts,
`scripts/run-schedule-page-hosting-contract.sh` asks the locked Playwright SDK
for the exact executable, verifies that it belongs to `PLAYWRIGHT_BROWSERS_PATH`,
and launches it headlessly. The verified path is forwarded through the
contract's clean `env -i` boundary as `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` and
is used by the dedicated Playwright configuration.

For local execution, install the locked dependencies and browser first:

```bash
npm ci --prefix client
PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" client/node_modules/.bin/playwright install chromium
PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" bash scripts/run-schedule-page-hosting-contract.sh \
  bash scripts/test-schedule-page-hosting.sh
```

If preparation fails, use the diagnostic's expected executable and root to
check that the locked revision is present. A launch failure usually means the
selected host lacks Chromium shared libraries; use the project's prebuilt E2E
runtime (CI) or install Playwright's documented host prerequisites once (local)
instead of ignoring the probe or running the contract with another browser.
