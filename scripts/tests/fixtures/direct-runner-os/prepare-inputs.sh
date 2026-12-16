#!/usr/bin/env bash
set -euo pipefail
# This build stage owns network provisioning; timed scenarios reuse verified bytes.
export ROOT_DIR=/fixture
export PLAYWRIGHT_BROWSERS_PATH=/prepared/browsers
mkdir -p /prepared/debs
rm -f /etc/apt/apt.conf.d/docker-clean
sed -i 's#http://archive.ubuntu.com/#https://archive.ubuntu.com/#g; s#http://security.ubuntu.com/#https://security.ubuntu.com/#g' \
  /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true
# Request and retain the publisher's gzip. KeepCompressedAs alone lets APT
# fetch xz and recompress it, changing the signed gzip digest.
apt-get -o APT::Update::Error-Mode=any -o Acquire::GzipIndexes=true \
  -o Acquire::IndexTargets::deb::Packages::CompressionTypes=gz \
  -o Acquire::IndexTargets::deb::Packages::KeepCompressedAs=gz update
mapfile -t packages < <(python3 - <<'PY'
import importlib.util, pathlib, sys
module = pathlib.Path('/fixture/scripts/ci/ubuntu_mirror_download.py')
sys.path.insert(0, str(module.parent))
spec = importlib.util.spec_from_file_location('mirror', module)
mirror = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mirror)
print('\n'.join(sorted(set(mirror.required('chromium')) | set(mirror.required('firefox')))))
PY
)
[ "${#packages[@]}" -gt 0 ]
printf '%s\n' "${packages[@]}" > /prepared/packages.txt
cp -a /var/lib/apt/lists /prepared/lists
DEBIAN_FRONTEND=noninteractive apt-get -y --download-only --reinstall --no-install-recommends install "${packages[@]}"
cp /var/cache/apt/archives/*.deb /prepared/debs/
DEBIAN_FRONTEND=noninteractive apt-get -y --no-download --no-install-recommends install "${packages[@]}"
node /runtime/node_modules/playwright/cli.js install chromium firefox
node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs probe chromium
node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs probe firefox
node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs record
