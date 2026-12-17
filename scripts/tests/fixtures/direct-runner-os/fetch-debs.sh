#!/usr/bin/env bash
# Keep resolution and authentication with APT, overlap independent archive
# transfers, then let the caller run the same transaction offline.
set -euo pipefail
plan=$(mktemp)
trap 'rm -f "$plan"' EXIT
apt-get -o Acquire::ForceHash=sha256 --print-uris -y --no-install-recommends install "$@" > "$plan"
cd /var/cache/apt/archives
install -d -o _apt -m 700 partial
grep "^'" "$plan" | xargs -P 8 -n 4 bash -ec '
  [[ $2 == *.deb && $2 != */* && $4 =~ ^SHA256:[a-fA-F0-9]{64}$ ]]
  /usr/lib/apt/apt-helper download-file "$1" "partial/$2" "$4"
  mv "partial/$2" "$2"
  echo fixture-archive-verified
' fetch
