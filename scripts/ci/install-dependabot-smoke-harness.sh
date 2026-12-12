#!/usr/bin/env bash
# Retry only the observed npm registry idle timeout, within a fixed setup bound.
set -euo pipefail

log_directory=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/dependabot-harness-install.XXXXXX")
trap 'rm -rf "$log_directory"' EXIT

for attempt in 1 2; do
    log_file="$log_directory/attempt-$attempt.log"
    status=0
    timeout --kill-after=5s 300s npm ci --prefix scripts/tests --ignore-scripts --no-audit --no-fund \
        >"$log_file" 2>&1 || status=$?
    cat "$log_file"
    if [ "$status" -eq 0 ]; then
        echo "Dependabot smoke harness install completed (attempt $attempt/2)."
        exit 0
    fi
    if [ "$attempt" -eq 1 ] && [ "$status" -eq 1 ] \
        && grep -Eq '^npm (ERR!|error) code EIDLETIMEOUT[[:space:]]*$' "$log_file" \
        && grep -Fq 'registry.npmjs.org' "$log_file"; then
        echo '::warning::Dependabot smoke harness registry idle timeout; retrying install once in 2s.' >&2
        sleep 2
        continue
    fi
    echo "::error::Dependabot smoke harness install failed (attempt $attempt/2, exit $status); updater smoke was not admitted." >&2
    exit "$status"
done
