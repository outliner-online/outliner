#!/usr/bin/env bash
set -o pipefail

if ! ps -eo comm=,args= | awk '$1 == "tinylicious" || ($1 ~ /^node/ && $0 ~ /[/]tinylicious([ /]|$)/) { found=1 } END { exit found }'; then
  echo "Tinylicious process detected or process inspection failed" >&2
  exit 1
fi
if command -v ss >/dev/null 2>&1; then
  if ! ss -H -ltn | awk '$4 ~ /:(7072|7082|7092)$/ { found=1 } END { exit found }'; then
    echo "Legacy listener detected or listener inspection failed" >&2
    exit 1
  fi
else
  # The immutable bootstrap lacks ss. Inspect both Linux TCP tables read-only;
  # missing/malformed evidence must fail, never waive the no-listener gate.
  if ! python3 "$(dirname "${BASH_SOURCE[0]}")/assert-no-legacy-listeners.py"; then
    echo "Legacy listener detected or listener inspection failed" >&2
    exit 1
  fi
fi
