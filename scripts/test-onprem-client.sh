#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root/client"

# This suite deliberately builds production output and starts the real
# on-premises server in each Playwright worker. It must not inherit Firebase
# emulator/test-mode configuration from the ordinary E2E runner.
VITE_OUTLINER_DEPLOYMENT_MODE=onprem NODE_ENV=production npm run build
selection=(--config playwright.onprem.config.ts "$@")
if [[ ! -v PW_EVIDENCE_CHECKOUT ]]; then
  exec npx playwright test "${selection[@]}"
fi

# Outside Playwright's output directory, unique even on a reused runner.
export PW_EVIDENCE_DIR
PW_EVIDENCE_DIR="$(mktemp -d)"
trap 'rm -rf -- "$PW_EVIDENCE_DIR"' EXIT
reporter=../scripts/ci/playwright-evidence-reporter.mjs
PW_EVIDENCE_PHASE=collection npx playwright test "${selection[@]}" --list --reporter="$reporter"
status=0
PW_EVIDENCE_PHASE=execution npx playwright test "${selection[@]}" --reporter="list,$reporter" || status=$?
if ! node ../scripts/ci/verify-playwright-evidence.mjs onprem chromium ""; then
  if (( status == 0 )); then status=1; fi
fi
exit "$status"
