# Required E2E OS acquisition boundary

Ordinary `CI` → `Test E2E` and ordinary `ci-test-e2e.yml` dispatch now run all
30 existing Chromium/Firefox matrix rows in the same immutable runtime. This
prioritizes stability over image pull time. Selection coverage, test commands,
shards, retries, reports, startup evidence, required completion check names and
failure propagation are unchanged. Production-build worker checks and independent
infrastructure regression jobs retain their existing setup; this is not a claim
that every CI job is free of OS acquisition.

## Trusted bootstrap

The reviewed manifest is `.github/container/e2e-runtime.json`. Both the job image
and its declared identity are pinned to:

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
write`, and `packages: read`. Container credentials use `${{ github.actor }}`
and `${{ github.token }}`, matching the working pilot's job-token route. The
existing `ci.yml` caller already supports this permission and is unchanged.
Pull/access failure fails the job before steps; there is no tag lookup,
privileged Docker invocation, package write grant or live APT fallback.
Do not replace the digest with `latest`.

Jammy's `/usr/bin/python3` creates an isolated venv for the existing pinned
`loguru==0.7.3 PyYAML==6.0.3`; host setup-python toolcache binaries are incompatible
with this image's glibc. Node remains selected by setup-node at 22. Java 21 and
required dpkg packages/tools are verified. The consumer manifest/OS/platform gate
and browser gate fail closed before service startup. Digest authenticity comes
from the independently read-back trusted producer and checked-in literal, not
from comparing a self-declared environment variable alone.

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

If a dependency update requires new OS libraries, first review the runtime change
separately and build it through the existing official trusted main pipeline.
Read back its successful source/run/job/digest, exercise both engines, then update
the checked-in manifest and both workflow literals together. Do not publish a
PR-authored image or repair OS packages inside the required app job. The existing
direct setup and real isolated OS acquisition fixtures remain available to the
independent CI infrastructure workflow, including #6120's separate work.

## Native GitHub verification after review

Use an ordinary PR CI run (not pilot mode), with an unchanged PR SHA, then inspect
that same attempt. Verify all 30 existing matrix jobs, selection coverage and
new-2/new-3/new-4 completion checks. Include Firefox and onprem, cold dependency
cache and a subsequent exact cache hit. Confirm container initialization uses the
literal digest and successful authentication using the existing job token; confirm setup runs the prebuilt verifier and does not invoke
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

## Local validation (2026-12-11)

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

The consumer now declares `packages: read` and job-token container credentials.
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
