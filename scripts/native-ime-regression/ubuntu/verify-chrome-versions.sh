#!/usr/bin/env bash
# Check the exact four-component version selected by Chrome for Testing Stable.
set -euo pipefail
export LC_ALL=C

expected=${1:?expected Chrome release}
browser=${2:?Chrome version output}
driver=${3:?ChromeDriver version output}
version='([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)'
chrome_pattern="^Google Chrome( for Testing)?[[:blank:]]+$version([[:blank:]]+\([^()]*\))?[[:blank:]]*$"
driver_pattern="^ChromeDriver[[:blank:]]+$version([[:blank:]]+\([^()]*\))?[[:blank:]]*$"

if [[ ! "$expected" =~ ^$version$ ]]; then
  echo 'Chrome Stable metadata has an invalid version' >&2
  exit 1
fi
if [[ ! "$browser" =~ $chrome_pattern ]]; then
  printf 'Chrome --version returned unrecognized output (expected release %s)\n' "$expected" >&2
  exit 1
fi
browser_release=${BASH_REMATCH[2]}
if [[ ! "$driver" =~ $driver_pattern ]]; then
  printf 'ChromeDriver --version returned unrecognized output (expected release %s)\n' "$expected" >&2
  exit 1
fi
driver_release=${BASH_REMATCH[1]}
printf 'Chrome Stable versions: expected=%s chrome=%s chromedriver=%s\n' "$expected" "$browser_release" "$driver_release"
if [[ "$browser_release" != "$expected" || "$driver_release" != "$expected" ]]; then
  echo 'Chrome Stable release mismatch' >&2
  exit 1
fi
