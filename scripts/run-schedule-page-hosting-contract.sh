#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"

if [[ $# -eq 0 ]]; then
  echo "usage: $0 <contract command> [args ...]" >&2
  exit 2
fi

probe="$(node "$repo/scripts/ci/prepare-schedule-hosting-browser.cjs")"
browser_executable="$(node -e 'const value=JSON.parse(process.argv[1]); if (!value.executable) process.exit(1); process.stdout.write(value.executable)' "$probe")"
echo "Verified Schedule Hosting Chromium ${browser_executable}"
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$browser_executable" exec "$@"
