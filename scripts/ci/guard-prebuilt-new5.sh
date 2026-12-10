#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_EVENT_NAME:-}" = workflow_dispatch ]]
[[ "${GITHUB_REPOSITORY:-}" = outliner-online/outliner ]]
[[ "${GITHUB_REF:-}" = refs/heads/dot/outliner-ci-prebuilt-new5-pilot ]]
[[ "${PILOT_CACHE_BUST:-}" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$ ]]
