#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"

# A caller may probe host dependency resolution for diagnostics, but the
# prebuilt runtime makes its success non-authoritative. The launch probe is
# the authority for whether the browser can be used.
if [[ $# -gt 0 ]] && ! "$@"; then
  echo "Optional Chromium dependency check failed; continuing with the prebuilt runtime." >&2
fi

"$repo/client/node_modules/.bin/playwright" install chromium
