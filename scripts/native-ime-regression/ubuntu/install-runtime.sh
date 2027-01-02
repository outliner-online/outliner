#!/usr/bin/env bash
# Image build only. Reuse the native Mozilla deb installation exercised by test-setup.sh.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
begin_stage() {
  stage=$1
  printf 'Native IME image: %s\n' "$stage"
}
trap 'status=$?; printf "Native IME image failed during %s (status %s)\n" "$stage" "$status" >&2; exit "$status"' ERR
begin_stage apt-dependencies
apt-get update --error-on=any
apt-get install -y git git-lfs sudo curl ca-certificates tar gzip unzip jq \
  openjdk-21-jre-headless lsof netcat-openbsd iproute2 procps util-linux \
  build-essential pkg-config libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev \
  libfcitx5core-dev nlohmann-json3-dev libgtk-3-0t64 libnss3 libgbm1 libasound2t64 \
  libdbus-glib-1-2 libxss1 libglib2.0-bin xauth

begin_stage desktop-user
# Mozc refuses to run as root. The job only uses this account for desktop sessions.
useradd --create-home --shell /bin/bash native-ime
install -d -m 1777 /tmp/.X11-unix
git init -q /opt/native-ime
cd /opt/native-ime
begin_stage firefox-and-observer-dependencies
IME_ARTIFACTS=/opt/native-ime/setup-evidence bash /tmp/native-ime-build/setup.sh

# Download Chrome for Testing and its matching driver from the same Stable release.
begin_stage chrome-stable-release
release=$(curl -fsSL https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json)
version=$(jq -er '.channels.Stable.version' <<< "$release")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
mkdir -p /opt/chrome-for-testing
for tool in chrome chromedriver; do
  begin_stage "$tool-download"
  url=$(jq -er --arg tool "$tool" '.channels.Stable.downloads[$tool][] | select(.platform=="linux64") | .url' <<< "$release")
  [[ "$url" == "https://storage.googleapis.com/chrome-for-testing-public/$version/linux64/$tool-linux64.zip" ]]
  curl --fail --silent --location --retry 2 --connect-timeout 15 --max-time 120 \
    --write-out "$tool download HTTP status: %{http_code}\n" "$url" -o "/tmp/$tool.zip"
  begin_stage "$tool-extraction"
  unzip -q "/tmp/$tool.zip" -d /opt/chrome-for-testing
  rm "/tmp/$tool.zip"
done
begin_stage chrome-version-command
chrome_version=$(/opt/chrome-for-testing/chrome-linux64/chrome --version)
begin_stage chromedriver-version-command
driver_version=$(/opt/chrome-for-testing/chromedriver-linux64/chromedriver --version)
begin_stage chrome-version-verification
bash /tmp/native-ime-build/verify-chrome-versions.sh "$version" "$chrome_version" "$driver_version"
begin_stage cleanup
rm -rf /opt/native-ime/.git /opt/native-ime/work/native-ime/geckodriver.tar.gz /tmp/native-ime-build /var/lib/apt/lists/*
echo 'Native IME image installation complete'
