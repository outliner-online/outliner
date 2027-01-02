#!/usr/bin/env bash
# Run in the exact candidate container with no network and a read-only checkout.
set -euo pipefail
: "${IME_ARTIFACTS:?}"
here=scripts/native-ime-regression/ubuntu
mkdir -p "$IME_ARTIFACTS"
rm -f "$IME_ARTIFACTS/proof.json"
cat /etc/os-release > "$IME_ARTIFACTS/os-release.txt"
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 24.04 ]]
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
test "$(command -v firefox)" = /usr/bin/firefox
dpkg-query -L firefox | grep -Fx "$(readlink -f /usr/bin/firefox)"
grep -F 'https://packages.mozilla.org/apt' /opt/native-ime/setup-evidence/firefox-candidate-policy.txt
java -version
for tool in nc lsof git-lfs ss g++ pkg-config runuser; do command -v "$tool"; done
IME_ARTIFACTS="$IME_ARTIFACTS/firefox" bash "$here/run.sh" --check-selection
IME_ARTIFACTS="$IME_ARTIFACTS/chrome" bash "$here/run.sh" --check-chrome
# This executable passes the version collection step but cannot launch a browser.
if IME_ARTIFACTS="$IME_ARTIFACTS/failed-launch" IME_FIREFOX_BINARY=/bin/true bash "$here/run.sh" --check-selection; then
  echo 'Invalid Firefox executable passed the native preflight' >&2
  exit 1
fi
python3 "$here/runtime-proof.py" "$IME_ARTIFACTS" "${IME_RUNTIME_IMAGE:?}"
