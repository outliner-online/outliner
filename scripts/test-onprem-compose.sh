#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
mark() { node "$ROOT/scripts/ci/compose-progress.cjs" "$1"; }
mark suite-entry

# Playwright performs the stopped copy as this host operator.
export OUTLINER_STORAGE_UID="$(id -u)"
export OUTLINER_STORAGE_GID="$(id -g)"
export OUTLINER_LOCAL_PASSWORD=${OUTLINER_LOCAL_PASSWORD:-compose-smoke-password}
export OUTLINER_DATA_DIR=${OUTLINER_DATA_DIR:-"$(mktemp -d)/data"}
export OUTLINER_ONPREM_PORT=${OUTLINER_ONPREM_PORT:-17070}
export OUTLINER_EGRESS_AUDIT_DIR=${OUTLINER_EGRESS_AUDIT_DIR:-"$(mktemp -d)/audit"}
COMPOSE=(docker compose -f "$ROOT/compose.onprem.yml" -f "$ROOT/compose.onprem.test.yml")
(
  umask 077
  mkdir -p "$OUTLINER_DATA_DIR" "$OUTLINER_EGRESS_AUDIT_DIR"
  : > "$OUTLINER_EGRESS_AUDIT_DIR/attempts.jsonl"
)

cleanup() {
  "${COMPOSE[@]}" down --remove-orphans >/dev/null 2>&1 || true
  if [[ "$OUTLINER_DATA_DIR" == /tmp/* ]]; then rm -rf "$(dirname "$OUTLINER_DATA_DIR")"; fi
  if [[ "$OUTLINER_EGRESS_AUDIT_DIR" == /tmp/* ]]; then rm -rf "$(dirname "$OUTLINER_EGRESS_AUDIT_DIR")"; fi
}
trap cleanup EXIT

mark intentional-config-fixtures
if env -u OUTLINER_LOCAL_PASSWORD "${COMPOSE[@]}" config --quiet >/dev/null 2>&1; then
  echo "compose unexpectedly accepted a missing OUTLINER_LOCAL_PASSWORD" >&2
  exit 1
fi
if env -u OUTLINER_DATA_DIR "${COMPOSE[@]}" config --quiet >/dev/null 2>&1; then
  echo "compose unexpectedly accepted a missing OUTLINER_DATA_DIR" >&2
  exit 1
fi
"${COMPOSE[@]}" config --quiet
mark compose-build
"${COMPOSE[@]}" build
mark compose-startup
"${COMPOSE[@]}" up -d --wait
mark runtime-checks

# Verify the running application image, not the host toolchain or a build-stage
# image, uses the required Node.js LTS major.
"${COMPOSE[@]}" exec -T app node -e \
  "if (process.versions.node.split('.')[0] !== '26') throw new Error('Expected Node 26, got ' + process.version)"

# Calibrate the observer before the actual scenario: this caught DNS attempt
# must be recorded and refused. Only post-calibration attempts fail the suite.
if "${COMPOSE[@]}" exec -T app node -e "require('dns').lookup('egress-audit-probe.invalid',()=>{})"; then
  echo "egress observer unexpectedly allowed its calibration request" >&2
  exit 1
fi
grep -q 'egress-audit-probe.invalid' "$OUTLINER_EGRESS_AUDIT_DIR/attempts.jsonl"
: > "$OUTLINER_EGRESS_AUDIT_DIR/attempts.jsonl"

# The production app joins only Docker's internal network, so it cannot reach
# external runtime services. The gateway has no application logic and merely
# forwards the one loopback-published TCP origin to the app.
app_networks=$(docker inspect "$("${COMPOSE[@]}" ps -q app)" --format '{{json .NetworkSettings.Networks}}')
runtime_network=$(docker network inspect outliner-onprem_runtime --format '{{.Internal}}')
if [[ "$runtime_network" != "true" || "$app_networks" != *"outliner-onprem_runtime"* || "$app_networks" == *"outliner-onprem_ingress"* ]]; then
  echo "on-prem app is not isolated on the internal runtime network" >&2
  exit 1
fi

cd "$ROOT/client"
mark browser-runner
npx playwright test --config playwright.compose-onprem.config.ts
mark post-browser-audit

if [[ -s "$OUTLINER_EGRESS_AUDIT_DIR/attempts.jsonl" ]]; then
  echo "on-prem server attempted external runtime access:" >&2
  cat "$OUTLINER_EGRESS_AUDIT_DIR/attempts.jsonl" >&2
  exit 1
fi

mark complete
