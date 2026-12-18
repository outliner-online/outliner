#!/usr/bin/env bash
set -euo pipefail
cp -r /source/scripts /fixture/scripts
# Workspace mounts can be private to their owner; the container's runner must
# be able to read the copied production scripts without writing them.
chmod -R a+rX /fixture/scripts
chmod a+r /fixture/client/package-lock.json
export ROOT_DIR=/fixture
# Preserve the managed container's legitimate egress route across sudo without
# changing production sudo policy. Loopback negative sources remain direct.
python3 - <<'PY'
import json, os, pathlib
proxy = os.environ.get('http_proxy') or os.environ.get('HTTP_PROXY')
if proxy:
    pathlib.Path('/etc/apt/apt.conf.d/80fixture-proxy').write_text(
        'Acquire::http::Proxy ' + json.dumps(proxy) + ';\n'
        'Acquire::http::Proxy::127.0.0.1 "DIRECT";\n')
PY

prepare_runtime() {
  local browser=$1 unusable=${2:-0}
  export PLAYWRIGHT_BROWSERS_PATH=/prepared/browsers
  if ! node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs verify; then
    echo 'FIXTURE_PROVISIONING_FAILURE prepared inputs missing or invalid' >&2
    exit 80
  fi
  # Observe the old native warm-up fail against deliberately unavailable public
  # transport, then install only bytes authenticated during provisioning.
  tee /etc/apt/apt.conf.d/99fixture-warmup-unavailable >/dev/null <<'EOF'
Acquire::http::Proxy "http://127.0.0.1:9";
Acquire::https::Proxy "http://127.0.0.1:9";
EOF
  local warmup_status=0
  timeout --signal=TERM --kill-after=2 10 apt-get \
    -o APT::Update::Error-Mode=any -o Acquire::Retries=0 \
    -o Acquire::http::Timeout=1 -o Acquire::https::Timeout=1 update \
    >/tmp/prepared-unavailable-update.log 2>&1 || warmup_status=$?
  if [ "$warmup_status" != 100 ]; then
    cat /tmp/prepared-unavailable-update.log >&2
    echo "FIXTURE_PROVISIONING_FAILURE expected native warm-up refusal; exit=$warmup_status" >&2
    exit 80
  fi
  echo "PREPARED_PUBLIC_WARMUP_UNAVAILABLE native-exit=$warmup_status"
  cp -a /prepared/lists/. /var/lib/apt/lists/
  cp /prepared/debs/*.deb /var/cache/apt/archives/
  mapfile -t prepared_packages < /prepared/packages.txt
  if [ "${#prepared_packages[@]}" -eq 0 ]; then
    echo 'FIXTURE_PROVISIONING_FAILURE empty prepared package contract' >&2
    exit 80
  fi
  if ! DEBIAN_FRONTEND=noninteractive timeout --signal=TERM --kill-after=5 120 \
    apt-get -y --no-download --no-install-recommends \
      -o Acquire::http::Proxy=http://127.0.0.1:9 \
      -o Acquire::https::Proxy=http://127.0.0.1:9 install "${prepared_packages[@]}"; then
    echo 'FIXTURE_PROVISIONING_FAILURE offline prerequisite transaction' >&2
    exit 80
  fi
  if [ "$unusable" = 1 ]; then
    node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs break "$browser"
  fi
  if ! node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs probe "$browser"; then
    echo 'FIXTURE_PROVISIONING_FAILURE prepared browser launch' >&2
    exit 80
  fi
  rm -f /etc/apt/apt.conf.d/99fixture-warmup-unavailable
}

warm_observed_control() {
  prepare_runtime "${1:-firefox}"
  dpkg --remove --force-depends lsof
  if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
    echo 'FIXTURE_PROVISIONING_FAILURE probe package remains installed' >&2
    exit 80
  fi
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* /var/cache/apt/archives/*.deb /prepared/debs/lsof_*.deb
  if find /var/cache/apt/archives /prepared/debs -name 'lsof_*.deb' -print -quit | grep -q .; then
    echo 'FIXTURE_PROVISIONING_FAILURE cached probe bytes remain' >&2
    exit 80
  fi
  echo OBSERVED_PREPARED_INPUTS_READY_PROBE_ABSENT
}

stage_firefox_pool() {
  local snapshot=/fixture/scripts/tests/fixtures/direct-runner-os/ubuntu-index-snapshot.cjs
  node "$snapshot" capture
  node /fixture/scripts/tests/fixtures/direct-runner-os/prepared-runtime.cjs verify
  start_ubuntu_index_replay "$1"
  shift
  # Start with empty lists. Let native APT check signatures, freshness, and
  # both index and package hashes over the same paths used by setup.
  apt-get -o APT::Update::Error-Mode=any -o Acquire::Check-Date=true \
    -o Acquire::Check-Valid-Until=true "$@" update
  python3 -c 'import sys; sys.path.insert(0, "/fixture/scripts/ci"); import ubuntu_mirror_download as m; print(*m.required("firefox"), sep="\n")' \
    > /tmp/firefox-packages
  mapfile -t packages < /tmp/firefox-packages
  node "$snapshot" packages "${packages[@]}"
}

warm_microsoft_control() {
  local index=/prepared/lists/archive.ubuntu.com_ubuntu_dists_resolute_main_binary-amd64_Packages.gz
  local -a freshness=()
  export PLAYWRIGHT_BROWSERS_PATH=/prepared/browsers
  echo "MICROSOFT_PROVISIONING_BEGIN case=$1"
  test "$(ls /sys/class/net)" = lo
  case "$1" in
    microsoft-input-missing) rm "$index" ;;
    microsoft-input-corrupt) printf x | dd of="$index" conv=notrunc status=none ;;
    # Exercise APT expiry with untouched signed bytes and a stricter lifetime.
    microsoft-input-expired) freshness=(-o Acquire::Max-ValidTime=1) ;;
  esac
  stage_firefox_pool "$1" "${freshness[@]}"
  DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends install "${packages[@]}"
  test "$(dpkg-query -W -f='${Status}' lsof)" = 'install ok installed'
  dpkg --remove --force-depends lsof >/dev/null 2>&1 || true
  ! dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'
  # Capture the native resolver evidence while the signed Ubuntu indices are
  # still available. The observed-layout test deliberately removes all source
  # files below, so recomputing the transaction later would be non-authoritative.
  python3 - <<'PY'
import importlib.util, pathlib, re, subprocess, sys
path = pathlib.Path('/fixture/scripts/ci/ubuntu_mirror_download.py')
sys.path.insert(0, str(path.parent))
spec = importlib.util.spec_from_file_location('mirror', path)
mirror = importlib.util.module_from_spec(spec); spec.loader.exec_module(mirror)
packages = mirror.required('firefox')
depends = subprocess.check_output([
    'apt-cache', 'depends', '--recurse', '--no-recommends', '--no-suggests',
    '--no-conflicts', '--no-breaks', '--no-replaces', '--no-enhances', *packages,
], text=True)
providers = mirror.installed_package_providers()
lines = depends.splitlines()
choices = []
for index, line in enumerate(lines[:-1]):
    match = re.match(r'^\s*\|(?:Pre)?Depends:\s*<([^>]+)>', line)
    if not match:
        continue
    virtual = match.group(1)
    next_name = lines[index + 1].strip().split(':')[0]
    choices.extend((virtual, concrete) for concrete in providers.get(virtual, ())
                   if concrete == next_name)
if not choices:
    raise SystemExit('fixture requires a leading alternative selected by an installed provider')
virtual, concrete = sorted(choices)[0]
rows = mirror.transaction([], packages)
if not rows:
    raise SystemExit('fixture requires an unrelated concrete transaction row')
if concrete in mirror.resolved_package_names(rows):
    raise SystemExit('installed leading-alternative provider unexpectedly appears in transaction')
pathlib.Path('/tmp/microsoft-provider-name').write_text(concrete)
pathlib.Path('/tmp/microsoft-provider-preconditions').write_text(
    f'LEADING_VIRTUAL {virtual}\nINSTALLED_SELECTED_PROVIDER {concrete}\n'
    f'PROVIDER_ABSENT_FROM_TRANSACTION {concrete}\nUNRELATED_TRANSACTION {rows[0]}\n')
PY
  echo UBUNTU_SIGNED_SNAPSHOT_PREPARED
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* /var/cache/apt/archives/*.deb
}

warm_azure_control() {
  warm_observed_control chromium
  mapfile -t azure_fonts < <(grep '^fonts-' /prepared/packages.txt)
  if [ "${#azure_fonts[@]}" -lt 1 ]; then
    echo 'FIXTURE_PROVISIONING_FAILURE Chromium font contract is absent' >&2
    exit 80
  fi
  printf '%s\n' "${azure_fonts[@]}" > /tmp/azure-font-packages
  dpkg --remove --force-depends "${azure_fonts[@]}"
  rm -f /var/cache/apt/archives/*.deb /prepared/debs/fonts-*.deb
  for package in lsof "${azure_fonts[@]}"; do
    if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then
      echo 'FIXTURE_PROVISIONING_FAILURE Azure probe package remains installed' >&2
      exit 80
    fi
  done
  if find /var/cache/apt/archives /prepared/debs -name 'fonts-*.deb' -print -quit | grep -q .; then
    echo 'FIXTURE_PROVISIONING_FAILURE Azure font bytes remain cached' >&2
    exit 80
  fi
  echo "AZURE_REQUIRED_PACKAGES_ABSENT lsof ${azure_fonts[*]}"
}

write_observed_layout() {
  local security_suites=${1:-resolute-security}
  local first_host=${2:-us-east-2.ec2.archive.ubuntu.com}
  cat > /etc/apt/sources.list.d/ubuntu.sources <<EOF
# Redacted runner image source guidance; comments are preserved.

# A second non-semantic comment paragraph matches the observed source shape.

Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: resolute resolute-updates resolute-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: $security_suites
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
  printf '%s\tpriority:1\n%s\tpriority:2\n%s\tpriority:3\n' \
    "http://$first_host/ubuntu/" \
    https://archive.ubuntu.com/ubuntu/ \
    https://security.ubuntu.com/ubuntu/ > /etc/apt/apt-mirrors.txt
  cat > /etc/apt/apt.conf.d/99observed-layout-paths <<'EOF'
Dir "/";
Dir::Etc "etc/apt";
Dir::Etc::sourcelist "sources.list";
Dir::Etc::sourceparts "sources.list.d";
Dir::Etc::trusted "trusted.gpg";
Dir::Etc::trustedparts "trusted.gpg.d";
EOF
}

start_first_mirror() {
  local block_alternative=${1:-0}
  local first_host=${2:-us-east-2.ec2.archive.ubuntu.com}
  local stall_packages=${3:-1}
  case "$stall_packages" in 0|1) ;; *) exit 64 ;; esac
  echo "127.0.0.1 $first_host" >> /etc/hosts
  printf 'Acquire::http::Proxy::%s "DIRECT";\n' "$first_host" >> /etc/apt/apt.conf.d/80fixture-proxy
  if [ "$block_alternative" = 1 ]; then
    echo 'Acquire::https::Proxy::archive.ubuntu.com "http://127.0.0.1:18083";' >> /etc/apt/apt.conf.d/80fixture-proxy
  fi
  BLOCK_ALTERNATIVE="$block_alternative" STALL_PACKAGES="$stall_packages" \
    python3 -u /fixture/scripts/tests/fixtures/direct-runner-os/first-mirror-stall.py > /tmp/first-mirror.log 2>&1 &
  proxy_pid=$!
  trap 'cat /tmp/first-mirror.log; kill "$proxy_pid" 2>/dev/null || true' EXIT
  for _ in {1..100}; do grep -q OBSERVED_FIRST_MIRROR_LISTENING /tmp/first-mirror.log && break; sleep .05; done
  grep -q OBSERVED_FIRST_MIRROR_LISTENING /tmp/first-mirror.log
}

start_partial_alternative() {
  local failed_pocket=${1:-backports}
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -subj /CN=archive.ubuntu.com -addext 'subjectAltName=DNS:archive.ubuntu.com' \
    -keyout /tmp/archive-fixture.key -out /usr/local/share/ca-certificates/archive-fixture.crt \
    >/dev/null 2>&1
  cp /usr/local/share/ca-certificates/archive-fixture.crt /tmp/archive-fixture.crt
  update-ca-certificates >/dev/null
  # Route only native APT through the control; urllib retains public DNS.
  echo 'Acquire::https::Proxy::archive.ubuntu.com "http://127.0.0.1:18092";' >> /etc/apt/apt.conf.d/80fixture-proxy
  python3 -u /fixture/scripts/tests/fixtures/direct-runner-os/partial-alternative.py "resolute-$failed_pocket" \
    > /tmp/partial-alternative.log 2>&1 &
  partial_pid=$!
  trap 'cat /tmp/first-mirror.log /tmp/partial-alternative.log; kill "$proxy_pid" "$partial_pid" 2>/dev/null || true' EXIT
  for _ in {1..100}; do grep -q PARTIAL_ALTERNATIVE_LISTENING /tmp/partial-alternative.log && break; sleep .05; done
  grep -q PARTIAL_ALTERNATIVE_LISTENING /tmp/partial-alternative.log
}

verify_base_only_required_transaction() {
  python3 - <<'PY'
from pathlib import Path
import os
import subprocess
import sys
import tempfile
sys.path.insert(0, '/fixture/scripts/ci')
from ubuntu_mirror_download import apt_options, copy_sources, required, transaction
with tempfile.TemporaryDirectory(prefix='fixture-base-only-') as name:
    directory=Path(name)
    directory.chmod(0o755)
    sources=('Types: deb\nURIs: https://archive.ubuntu.com/ubuntu/\n'
             'Suites: resolute\nComponents: main universe restricted multiverse\n'
             'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n')
    options=[*apt_options(), '-o', 'Dir::Etc::sourcelist=/dev/null',
             *copy_sources(Path('/etc/apt'),directory,sources,'')]
    subprocess.run(['apt-get',*options,'update'],check=True,timeout=90,
                   env={**os.environ,'LC_ALL':'C'})
    indexes=[path.name for path in (directory/'lists').iterdir() if path.is_file()]
    if not any('_dists_resolute_InRelease' in name for name in indexes):
        raise SystemExit('base-only control did not acquire its signed release')
    if any('_dists_resolute-' in name for name in indexes):
        raise SystemExit('base-only control acquired another suite')
    rows=transaction(options,required('firefox'))
    if not any(row.startswith('Inst lsof ') and '/resolute ' in row for row in rows):
        raise SystemExit('base-only control requires a missing lsof transaction from resolute')
    for row in rows:
        print('BASE_ONLY_NATIVE_TRANSACTION ' + row,flush=True)
    print('BASE_ONLY_REQUIRED_TRANSACTION_VERIFIED',flush=True)
PY
}

write_microsoft_catalog() {
  local supplies_required=${1:-0}
  local stale_catalog=${2:-0}
  mkdir -p /tmp/microsoft-repo/main/binary-amd64
  if [ "$supplies_required" = 1 ]; then
    printf 'Package: lsof\nVersion: 99\nArchitecture: amd64\n\n' > /tmp/microsoft-packages
  elif [ "$supplies_required" = 2 ]; then
    printf 'Package: libc6\nVersion: 99\nArchitecture: amd64\n\n' > /tmp/microsoft-packages
  elif [ "$supplies_required" = 3 ]; then
    provider=$(cat /tmp/microsoft-provider-name)
    printf 'Package: %s\nVersion: 99\nArchitecture: amd64\n\n' "$provider" > /tmp/microsoft-packages
  else
    printf 'Package: microsoft-fixture-only\nVersion: 1\nArchitecture: amd64\n\n' > /tmp/microsoft-packages
  fi
  cp /tmp/microsoft-packages /tmp/microsoft-repo/main/binary-amd64/Packages
  gzip -c /tmp/microsoft-packages > /tmp/microsoft-repo/main/binary-amd64/Packages.gz
  xz -c /tmp/microsoft-packages > /tmp/microsoft-repo/main/binary-amd64/Packages.xz
  package_size=$(stat -c %s /tmp/microsoft-repo/main/binary-amd64/Packages)
  package_digest=$(sha256sum /tmp/microsoft-repo/main/binary-amd64/Packages | cut -d ' ' -f 1)
  gz_size=$(stat -c %s /tmp/microsoft-repo/main/binary-amd64/Packages.gz)
  gz_digest=$(sha256sum /tmp/microsoft-repo/main/binary-amd64/Packages.gz | cut -d ' ' -f 1)
  xz_size=$(stat -c %s /tmp/microsoft-repo/main/binary-amd64/Packages.xz)
  xz_digest=$(sha256sum /tmp/microsoft-repo/main/binary-amd64/Packages.xz | cut -d ' ' -f 1)
  if [ "$stale_catalog" = 1 ]; then
    release_date='Sat, 01 Jan 2000 00:00:00 +0000'
    valid_until='Sun, 02 Jan 2000 00:00:00 +0000'
  else
    release_date=$(date -Ru)
    valid_until=$(date -Ru -d '+1 day')
  fi
  printf 'Origin: Microsoft\nLabel: Microsoft fixture\nSuite: resolute\nCodename: resolute\nArchitectures: amd64\nComponents: main\nDate: %s\nValid-Until: %s\nSHA256:\n %s %s main/binary-amd64/Packages\n %s %s main/binary-amd64/Packages.gz\n %s %s main/binary-amd64/Packages.xz\n' \
    "$release_date" "$valid_until" "$package_digest" "$package_size" \
    "$gz_digest" "$gz_size" "$xz_digest" "$xz_size" \
    > /tmp/microsoft-repo/Release
  GNUPGHOME=/tmp/microsoft-gpg; export GNUPGHOME
  if [ ! -d "$GNUPGHOME" ]; then
    mkdir -m 700 "$GNUPGHOME"
    gpg --batch --passphrase '' --quick-generate-key 'Microsoft fixture <fixture@example.invalid>' rsa2048 sign 0 >/dev/null 2>&1
  fi
  gpg --batch --yes --output /tmp/microsoft-repo/Release.gpg --detach-sign /tmp/microsoft-repo/Release
  gpg --batch --yes --output /usr/share/keyrings/microsoft-prod.gpg --export
}

start_microsoft_refusal() {
  local supplies_required=${1:-0}
  local stale_catalog=${2:-0}
  echo '127.0.0.1 packages.microsoft.com' >> /etc/hosts
  echo 'Acquire::https::Proxy::packages.microsoft.com "DIRECT";' >> /etc/apt/apt.conf.d/80fixture-proxy
  # Serve a real TLS response with the fixture's trusted certificate.  APT
  # performs normal certificate verification before observing the controlled
  # HTTP outcome.
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -subj /CN=packages.microsoft.com -addext 'subjectAltName=DNS:packages.microsoft.com' \
    -keyout /tmp/microsoft.key -out /usr/local/share/ca-certificates/microsoft-fixture.crt >/dev/null 2>&1
  update-ca-certificates >/dev/null
  write_microsoft_catalog "$supplies_required" "$stale_catalog"
  cat > /tmp/microsoft-403.py <<'PY'
import http.server, pathlib, ssl, urllib.parse
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def empty_response(self, status):
        self.send_response(status); self.send_header('Content-Length', '0')
        self.end_headers(); self.wfile.flush()
    def do_GET(self):
        print('MICROSOFT_SOURCE_REQUEST ' + self.path, flush=True)
        prefix = '/ubuntu/26.04/prod/dists/resolute/'
        path = urllib.parse.urlsplit(self.path).path
        if path == prefix + 'InRelease':
            print('MICROSOFT_SOURCE_RESPONSE 403 ' + path, flush=True)
            self.empty_response(403); return
        if path == prefix + 'Release' and not self.headers.get('User-Agent', '').startswith('Python-urllib/'):
            print('MICROSOFT_SOURCE_RESPONSE 403 ' + path, flush=True)
            self.empty_response(403); return
        relative = path.removeprefix(prefix)
        target = pathlib.Path('/tmp/microsoft-repo') / relative
        if not path.startswith(prefix) or not target.is_file():
            print('MICROSOFT_SOURCE_RESPONSE 404 ' + path, flush=True)
            self.empty_response(404); return
        data = target.read_bytes()
        print('MICROSOFT_SOURCE_RESPONSE 200 ' + path, flush=True)
        self.send_response(200); self.send_header('Content-Length', str(len(data)))
        self.end_headers(); self.wfile.write(data)
    def log_message(self, *_): pass
server = http.server.ThreadingHTTPServer(('0.0.0.0', 443), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain('/usr/local/share/ca-certificates/microsoft-fixture.crt', '/tmp/microsoft.key')
server.socket = context.wrap_socket(server.socket, server_side=True)
print('MICROSOFT_SOURCE_LISTENING', flush=True)
server.serve_forever()
PY
  : > /tmp/microsoft-source.log
  python3 -u /tmp/microsoft-403.py >>/tmp/microsoft-source.log 2>&1 &
  microsoft_pid=$!
  trap 'cat /tmp/microsoft-source.log /tmp/ubuntu-snapshot.log; kill "$microsoft_pid" "$snapshot_pid" 2>/dev/null || true' EXIT
  for _ in {1..100}; do grep -q MICROSOFT_SOURCE_LISTENING /tmp/microsoft-source.log && break; sleep .05; done
  grep -q MICROSOFT_SOURCE_LISTENING /tmp/microsoft-source.log
  printf '%s\n' 'deb [arch=amd64,arm64,armhf signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main' > /etc/apt/sources.list.d/microsoft-prod.list
}

assert_no_outage_phase() {
  local log=$1 pattern
  for pattern in 'Direct-runner stage: apt-install' 'APT-MIRROR stage=install-no-download' \
    'Direct-runner stage: playwright-install-deps' 'Direct-runner stage: playwright-browser' \
    'Direct-runner stage: ready'; do
    if grep -Fq "$pattern" "$log"; then
      echo "Forbidden outage outcome observed: $pattern" >&2
      return 1
    fi
  done
}

start_ubuntu_index_replay() {
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -subj /CN=archive.ubuntu.com \
    -addext 'subjectAltName=DNS:archive.ubuntu.com,DNS:security.ubuntu.com' \
    -keyout /tmp/ubuntu-snapshot.key -out /usr/local/share/ca-certificates/ubuntu-snapshot.crt >/dev/null 2>&1
  update-ca-certificates >/dev/null
  local replay=/fixture/scripts/tests/fixtures/direct-runner-os/ubuntu-index-snapshot.cjs
  if [[ $1 == nonroot-* ]]; then
    node "$replay" serve "$1" &
    snapshot_pid=$!
    trap 'kill "$snapshot_pid" 2>/dev/null || true' EXIT
  else
    node "$replay" serve >> /tmp/ubuntu-snapshot.log 2>&1 &
    snapshot_pid=$!
    trap 'cat /tmp/ubuntu-snapshot.log; kill "$snapshot_pid" 2>/dev/null || true' EXIT
  fi
  for _ in {1..100}; do
    if curl --silent --fail --noproxy '*' http://127.0.0.1:18089/health >/dev/null; then break; fi
    sleep .05
  done
  curl --silent --fail --noproxy '*' http://127.0.0.1:18089/health >/dev/null
  # Public index acquisition is deliberately unavailable in the timed phases.
  # The proxy serves only the original signed Ubuntu snapshot; it has no upstream.
  cat > /etc/apt/apt.conf.d/98fixture-ubuntu-snapshot <<'EOF'
Acquire::http::Proxy "http://127.0.0.1:9";
Acquire::https::Proxy "http://127.0.0.1:9";
Acquire::http::Proxy::us-east-2.ec2.archive.ubuntu.com "http://127.0.0.1:18089";
Acquire::http::Proxy::archive.ubuntu.com "http://127.0.0.1:18089";
Acquire::http::Proxy::security.ubuntu.com "http://127.0.0.1:18089";
Acquire::https::Proxy::archive.ubuntu.com "http://127.0.0.1:18089";
Acquire::https::Proxy::security.ubuntu.com "http://127.0.0.1:18089";
# With only lo, AI_ADDRCONFIG rejects forced IPv4 even for /etc/hosts entries.
Acquire::Connect::AddrConfig "false";
# Skip DNS SRV lookups before resolving the fixture hosts.
Acquire::EnableSrvRecords "false";
Acquire::https::Proxy::packages.microsoft.com "DIRECT";
#clear Acquire::CompressionTypes::Order;
Acquire::CompressionTypes::Order { "gz"; };
Acquire::By-Hash "false";
Acquire::Languages "none";
EOF
  echo MICROSOFT_PUBLIC_INDEX_ACQUISITION_DISABLED
}

prepare_microsoft_phase() {
  local phase=$1
  local supplies_required=$2
  local stale_catalog=$3

  # Every invocation of the production setup must begin from its own checked
  # package and source state.  In particular, do not let a preceding control's
  # failed (or unexpectedly successful) transaction decide the next result.
  dpkg --remove --force-depends lsof >/dev/null 2>&1 || true
  if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
    echo "$phase: required package lsof was not removed" >&2
    exit 1
  fi
  rm -f /var/lib/apt/lists/*packages.microsoft.com* /var/cache/apt/archives/lsof_*.deb
  write_observed_layout
  write_microsoft_catalog "$supplies_required" "$stale_catalog"
  : > /tmp/microsoft-source.log

  grep -Fxq \
    'deb [arch=amd64,arm64,armhf signed-by=/usr/share/keyrings/microsoft-prod.gpg] https://packages.microsoft.com/ubuntu/26.04/prod resolute main' \
    /etc/apt/sources.list.d/microsoft-prod.list || {
      echo "$phase: Microsoft source prerequisite is missing" >&2; exit 1;
    }
  grep -q '^URIs: mirror+file:/etc/apt/apt-mirrors.txt$' /etc/apt/sources.list.d/ubuntu.sources || {
    echo "$phase: observed Ubuntu source prerequisite is missing" >&2; exit 1;
  }
  test -s /tmp/microsoft-repo/Release -a -s /tmp/microsoft-repo/Release.gpg || {
    echo "$phase: Microsoft catalog prerequisite is missing" >&2; exit 1;
  }
  if [ "$stale_catalog" = 1 ]; then
    grep -q '^Date: Sat, 01 Jan 2000 00:00:00 +0000$' /tmp/microsoft-repo/Release || {
      echo "$phase: stale catalog prerequisite is missing" >&2; exit 1;
    }
  elif grep -q '^Date: Sat, 01 Jan 2000 00:00:00 +0000$' /tmp/microsoft-repo/Release; then
    echo "$phase: catalog unexpectedly contains stale evidence" >&2
    exit 1
  fi
  echo "MICROSOFT_PHASE_PREREQUISITES phase=$phase package=lsof-missing source=observed catalog=prepared"
}

validate_overlap_rejection() {
  local setup_log=$1
  local source_log=$2
  local status=$3
  if [ "$status" -eq 0 ]; then
    echo 'overlap: setup unexpectedly succeeded' >&2; return 1
  fi
  grep -q 'MICROSOFT_SOURCE_RESPONSE 403 .*/InRelease' "$source_log" || {
    echo 'overlap: phase-local Microsoft InRelease 403 is missing' >&2; return 1;
  }
  grep -q 'proof=microsoft-source-independence status=failed reason=required-package-overlap' "$setup_log" || {
    echo 'overlap: required-package overlap rejection is missing' >&2; return 1;
  }
  if grep -q 'Direct-runner stage: ready' "$setup_log"; then
    echo 'overlap: setup reached forbidden ready stage' >&2; return 1
  fi
  echo MICROSOFT_UNPROVEN_403_REJECTED
}

validate_stale_rejection() {
  local setup_log=$1
  local source_log=$2
  local status=$3
  if [ "$status" -eq 0 ]; then
    echo 'stale-catalog: setup unexpectedly succeeded' >&2; return 1
  fi
  grep -q 'MICROSOFT_SOURCE_RESPONSE 403 .*/InRelease' "$source_log" || {
    echo 'stale-catalog: phase-local Microsoft InRelease 403 is missing' >&2; return 1;
  }
  grep -q 'proof=microsoft-source-independence status=started trigger=observed-403' "$setup_log" || {
    echo 'stale-catalog: independence proof did not start' >&2; return 1;
  }
  grep -q 'proof=microsoft-source-independence phase=catalog-freshness result=rejected reason=not-current' \
    "$setup_log" || {
      echo 'stale-catalog: phase-local freshness rejection is missing' >&2; return 1;
    }
  if grep -q 'proof=microsoft-source-independence status=established' "$setup_log"; then
    echo 'stale-catalog: independence was unexpectedly established' >&2; return 1
  fi
  if grep -q 'Direct-runner stage: ready' "$setup_log"; then
    echo 'stale-catalog: setup reached forbidden ready stage' >&2; return 1
  fi
  echo MICROSOFT_STALE_403_REJECTED
}

run_microsoft_phase_oracle_controls() {
  local directory=/tmp/microsoft-phase-oracle-controls
  local setup_log=$directory/setup.log
  local source_log=$directory/source.log
  local output=$directory/output.log
  mkdir -p "$directory"
  printf '%s\n' 'MICROSOFT_SOURCE_RESPONSE 403 /ubuntu/26.04/prod/dists/resolute/InRelease' > "$source_log"

  printf '%s\n' \
    'APT-MIRROR proof=microsoft-source-independence status=failed reason=required-package-overlap' \
    'Direct-runner stage: ready' > "$setup_log"
  if validate_overlap_rejection "$setup_log" "$source_log" 64 > "$output" 2>&1; then
    echo 'overlap oracle accepted a forbidden ready marker' >&2; exit 1
  fi
  if grep -q MICROSOFT_UNPROVEN_403_REJECTED "$output"; then
    echo 'overlap oracle emitted its rejection marker after failure' >&2; exit 1
  fi
  echo MICROSOFT_OVERLAP_FORBIDDEN_READY_REJECTED

  for forbidden in \
    'APT-MIRROR proof=microsoft-source-independence status=established' \
    'Direct-runner stage: ready'; do
    printf '%s\n' \
      'APT-MIRROR proof=microsoft-source-independence status=started trigger=observed-403' \
      'APT-MIRROR proof=microsoft-source-independence phase=catalog-freshness result=rejected reason=not-current' \
      "$forbidden" > "$setup_log"
    if validate_stale_rejection "$setup_log" "$source_log" 64 > "$output" 2>&1; then
      echo "stale-catalog oracle accepted forbidden evidence: $forbidden" >&2; exit 1
    fi
    if grep -q MICROSOFT_STALE_403_REJECTED "$output"; then
      echo 'stale-catalog oracle emitted its rejection marker after forbidden evidence' >&2; exit 1
    fi
  done
  echo MICROSOFT_STALE_FORBIDDEN_OUTCOMES_REJECTED

  printf '%s\n' \
    'APT-MIRROR proof=microsoft-source-independence status=started trigger=observed-403' \
    'APT-MIRROR contract/setup failure; no retry' > "$setup_log"
  if validate_stale_rejection "$setup_log" "$source_log" 64 > "$output" 2>&1; then
    echo 'stale-catalog oracle accepted a generic post-start failure' >&2; exit 1
  fi
  if grep -q MICROSOFT_STALE_403_REJECTED "$output"; then
    echo 'stale-catalog oracle emitted its rejection marker after generic failure' >&2; exit 1
  fi
  echo MICROSOFT_STALE_GENERIC_FAILURE_REJECTED
}

source /fixture/scripts/tests/fixtures/direct-runner-os/west-runner-controls.sh

case "$1" in
  observed-west-*)
    run_west_control "$1"
    ;;
  microsoft-only-no-ubuntu)
    warm_observed_control
    echo MICROSOFT_ONLY_CONTROL_COMPLETE
    write_microsoft_catalog
    mkdir -p /tmp/microsoft-repo/dists/resolute
    cp /tmp/microsoft-repo/Release /tmp/microsoft-repo/Release.gpg /tmp/microsoft-repo/dists/resolute/
    gpg --batch --yes --output /tmp/microsoft-repo/dists/resolute/InRelease \
      --clearsign /tmp/microsoft-repo/Release
    cp -a /tmp/microsoft-repo/main /tmp/microsoft-repo/dists/resolute/
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* /var/cache/apt/archives/*.deb
    find /var/lib/apt/lists -type f -delete
    printf '%s\n' 'deb [signed-by=/usr/share/keyrings/microsoft-prod.gpg] file:/tmp/microsoft-repo resolute main' \
      > /etc/apt/sources.list.d/microsoft-prod.list
    status=0
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-only.log || status=$?
    test "$status" = 79
    grep -q 'archive-unavailable stage=legacy-ubuntu-index-preflight' /tmp/microsoft-only.log
    policy=$(apt-cache policy microsoft-fixture-only)
    printf '%s\n' "$policy"
    grep -q 'Candidate: 1' <<< "$policy"
    assert_no_outage_phase /tmp/microsoft-only.log
    echo "MICROSOFT_ONLY_ARCHIVE_UNAVAILABLE exit=$status"
    ;;
  install-failure)
    warm_observed_control
    echo INSTALL_FAILURE_CONTROL_COMPLETE
    write_observed_layout
    cat > /etc/apt/apt.conf.d/99fixture-install-failure <<'EOF'
DPkg::Pre-Install-Pkgs { "echo FIXTURE_UNRELATED_INSTALL_FAILURE >&2; exit 42"; };
EOF
    status=0
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/install-failure.log || status=$?
    test "$status" = 100
    grep -q 'FIXTURE_UNRELATED_INSTALL_FAILURE' /tmp/install-failure.log
    grep -q 'APT-MIRROR stage=install-no-download exit=100' /tmp/install-failure.log
    if grep -q 'runner-setup archive-unavailable' /tmp/install-failure.log; then exit 1; fi
    if grep -q 'Direct-runner stage: ready' /tmp/install-failure.log; then exit 1; fi
    echo "UNRELATED_INSTALL_FAILURE_VERIFIED exit=$status"
    ;;
  microsoft-unrelated-403|microsoft-input-missing|microsoft-input-corrupt|microsoft-input-expired)
    trap 'echo "FIXTURE_PROVISIONING_FAILURE Microsoft Ubuntu admission exit=$?" >&2; exit 80' ERR
    set -E
    warm_microsoft_control "$1"
    trap - ERR
    test "$1" = microsoft-unrelated-403
    echo MICROSOFT_BEHAVIOR_BEGIN
    run_microsoft_phase_oracle_controls
    # Reuse this provisioned container for the overlap and stale-catalog
    # controls before the successful unrelated-source acquisition.
    start_microsoft_refusal
    prepare_microsoft_phase overlap 3 0
    cat /tmp/microsoft-provider-preconditions
    grep -q '^LEADING_VIRTUAL ' /tmp/microsoft-provider-preconditions
    provider=$(sed -n 's/^INSTALLED_SELECTED_PROVIDER //p' /tmp/microsoft-provider-preconditions)
    test -n "$provider"
    grep -Fxq "PROVIDER_ABSENT_FROM_TRANSACTION $provider" /tmp/microsoft-provider-preconditions
    grep -Eq '^UNRELATED_TRANSACTION (Inst|Conf|Remv) ' /tmp/microsoft-provider-preconditions
    test "$(gzip -dc /tmp/microsoft-repo/main/binary-amd64/Packages.gz)" = \
      "$(printf 'Package: %s\nVersion: 99\nArchitecture: amd64' "$provider")"
    # Certificate-store maintenance is intentionally completed before the
    # observed runner layout is installed. This keeps the fixture's effective
    # APT source contract deterministic across base-image hook changes.
    test "$(curl --silent --output /dev/null --write-out '%{http_code}' \
      https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/InRelease)" = 403
    grep -q 'MICROSOFT_SOURCE_REQUEST /ubuntu/26.04/prod/dists/resolute/InRelease' /tmp/microsoft-source.log
    # The curl prerequisite probe is not evidence for the setup invocation.
    : > /tmp/microsoft-source.log
    status=0
    E2E_BROWSER=firefox E2E_OS_BUDGET_SECONDS=30 bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-unproven.log || status=$?
    validate_overlap_rejection /tmp/microsoft-unproven.log /tmp/microsoft-source.log "$status"

    prepare_microsoft_phase stale-catalog 0 1
    status=0
    E2E_BROWSER=firefox E2E_OS_BUDGET_SECONDS=30 bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-stale.log || status=$?
    validate_stale_rejection /tmp/microsoft-stale.log /tmp/microsoft-source.log "$status"

    prepare_microsoft_phase unrelated-source 0 0
    : > /tmp/ubuntu-snapshot.log
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-setup.log
    grep -q 'proof=microsoft-source-independence status=started trigger=observed-403' /tmp/microsoft-setup.log
    grep -q 'proof=microsoft-source-independence status=established' /tmp/microsoft-setup.log
    grep -q 'stage=independence-download-first exit=0' /tmp/microsoft-setup.log
    grep -q 'stage=independence-install-no-download exit=0' /tmp/microsoft-setup.log
    grep -q 'source=microsoft-ubuntu-26.04-prod role=excluded-from-private-resolution' /tmp/microsoft-setup.log
    if ! grep -q 'MICROSOFT_SOURCE_REQUEST .*/InRelease' /tmp/microsoft-source.log; then
      echo 'fixture expected the real APT InRelease request' >&2; exit 1
    fi
    if ! grep -q 'MICROSOFT_SOURCE_RESPONSE 403 .*/InRelease' /tmp/microsoft-source.log; then
      echo 'fixture expected the real APT 403 response' >&2; exit 1
    fi
    grep -q 'MICROSOFT_SOURCE_REQUEST .*/Release.gpg' /tmp/microsoft-source.log
    test "$(dpkg-query -W -f='${Status}' lsof)" = 'install ok installed'
    grep -q '"browserEngine":"firefox".*"status":"launched"' /tmp/microsoft-setup.log
    echo MICROSOFT_UNRELATED_FIREFOX_LAUNCHED
    grep -q 'Direct-runner setup outcome: stage=ready exit=0' /tmp/microsoft-setup.log
    grep -Eq 'UBUNTU_SNAPSHOT_REQUEST status=200 path=/ubuntu/dists/.*/Packages\.gz$' /tmp/ubuntu-snapshot.log
    grep -Eq 'UBUNTU_SNAPSHOT_REQUEST status=200 path=/ubuntu/pool/.*/lsof_.*\.deb$' /tmp/ubuntu-snapshot.log
    echo MICROSOFT_UNRELATED_LSOF_ACQUIRED_INSTALLED
    echo MICROSOFT_UNRELATED_403_READY
    ;;
  observed-azure-layout-failover|observed-azure-total-failure)
    warm_azure_control
    write_observed_layout resolute-security azure.archive.ubuntu.com
    blocked=0
    if [ "$1" = observed-azure-total-failure ]; then blocked=1; fi
    start_first_mirror "$blocked" azure.archive.ubuntu.com
    status=0
    E2E_BROWSER=chromium bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/azure-setup.log || status=$?
    grep -q 'APT-MIRROR profile=azure-resolute-priority1' /tmp/azure-setup.log
    grep -q 'APT-MIRROR retry-evidence=' /tmp/azure-setup.log
    grep -q OBSERVED_FIRST_MIRROR_PACKAGE_STALL /tmp/first-mirror.log
    if [ "$blocked" = 1 ]; then
      case "$status" in 100|124) ;; *) exit 64 ;; esac
      grep -q OBSERVED_ALTERNATIVE_BLOCKED /tmp/first-mirror.log
      grep -Eq 'APT-MIRROR stage=(retry-update|download-retry) exit=(100|124)' /tmp/azure-setup.log
      if grep -Eq 'APT-MIRROR stage=install-no-download|Direct-runner stage: (playwright-install-deps|ready)|"status":"launched"|APT mirror profile unsupported/target absent; using existing setup.' /tmp/azure-setup.log; then
        echo 'Azure exhausted transport reached a forbidden installation or readiness outcome' >&2
        exit 1
      fi
      for package in lsof "${azure_fonts[@]}"; do
        if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then
          echo 'Azure exhausted transport installed a required probe package' >&2
          exit 1
        fi
      done
      echo "AZURE_TOTAL_FAILURE_VERIFIED exit=$status"
    else
      test "$status" = 0
      grep -q 'APT-MIRROR stage=download-retry exit=0' /tmp/azure-setup.log
      test "$(grep -c 'APT-MIRROR stage=install-no-download exit=0' /tmp/azure-setup.log)" = 1
      for package in lsof "${azure_fonts[@]}"; do
        grep -E -q "https://archive.ubuntu.com/ubuntu.*$package|$package.*https://archive.ubuntu.com/ubuntu" /tmp/azure-setup.log
        test "$(dpkg-query -W -f='${Status}' "$package")" = 'install ok installed'
      done
      cd /fixture/client
      node - <<'NODE'
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({headless: true});
  const page = await browser.newPage();
  await page.setContent('<title>Azure ranked acquisition</title>');
  if (await page.title() !== 'Azure ranked acquisition') throw new Error('browser assertion failed');
  await browser.close();
  console.log('AZURE_FAILOVER_CHROMIUM_EXECUTED');
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
    fi
    ;;
  observed-azure-security-unavailable)
    write_observed_layout resolute-security azure.archive.ubuntu.com
    export BLOCK_SECURITY=1
    start_first_mirror 1 azure.archive.ubuntu.com
    echo 'Acquire::https::Proxy::security.ubuntu.com "http://127.0.0.1:18083";' >> /etc/apt/apt.conf.d/80fixture-proxy
    status=0
    E2E_BROWSER=chromium bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/azure-security.log || status=$?
    case "$status" in 100|124) ;; *) exit 64 ;; esac
    grep -q 'APT-MIRROR profile=azure-resolute-priority1' /tmp/azure-security.log
    grep -q OBSERVED_SECURITY_BLOCKED /tmp/first-mirror.log
    grep -q 'APT-MIRROR stage=update exit=' /tmp/azure-security.log
    if grep -Eq 'APT-MIRROR stage=(download-first|retry-update|download-retry|install-no-download)|Direct-runner stage: (playwright-install-deps|ready)|"status":"launched"' /tmp/azure-security.log; then
      echo 'Azure required security source failure entered package acquisition or readiness' >&2
      exit 1
    fi
    if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
      echo 'Azure required security source failure installed a missing package' >&2
      exit 1
    fi
    echo "AZURE_SECURITY_SOURCE_FAILURE_VERIFIED exit=$status"
    ;;
  observed-azure-unsafe-rejected)
    rejected=0
    # These spellings are valid native Deb822 fields, including folded values.
    for field in 'Check-Valid-Until: no' 'trusted: yes' 'tRuStEd:yes' $'Trusted:\n yes' \
      'check-valid-until:no' $'check-valid-until:\n no' 'allow-insecure:yes' 'Valid-Until-Min:0'; do
      write_observed_layout resolute-security azure.archive.ubuntu.com
      printf '%s\n' "$field" >> /etc/apt/sources.list.d/ubuntu.sources
      status=0
      E2E_BROWSER=chromium bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/azure-unsafe.log || status=$?
      test "$status" = 64
      grep -q 'APT-MIRROR unsafe source; refusing acquisition' /tmp/azure-unsafe.log
      if grep -Eq 'APT-MIRROR stage=|Direct-runner stage: (apt-update|playwright-install-deps|ready)|"status":"launched"|APT mirror profile unsupported/target absent; using existing setup.' /tmp/azure-unsafe.log; then
        echo 'Azure unsafe source entered forbidden acquisition or readiness' >&2
        exit 1
      fi
      rejected=$((rejected + 1))
    done
    echo "AZURE_UNSAFE_SOURCE_REJECTED cases=$rejected"
    ;;
  observed-layout-failover)
    # Warm only the unrelated prerequisites and locked browser. The control
    # below then removes lsof and every cached package byte before exercising
    # the observed source layout through the real setup entry point.
    warm_observed_control
    write_observed_layout
    start_first_mirror
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/observed-setup.log
    grep -q 'APT-MIRROR retry-evidence=' /tmp/observed-setup.log
    grep -q 'APT-MIRROR stage=download-retry exit=0' /tmp/observed-setup.log
    grep -q OBSERVED_FIRST_MIRROR_PACKAGE_STALL /tmp/first-mirror.log
    grep -E -q 'https://archive.ubuntu.com/ubuntu.*lsof|lsof.*https://archive.ubuntu.com/ubuntu' /tmp/observed-setup.log
    test "$(dpkg-query -W -f='${Status}' lsof)" = 'install ok installed'
    cd /fixture/client
    node - <<'NODE'
const { firefox } = require('playwright');
(async () => {
  const browser = await firefox.launch({headless: true});
  const page = await browser.newPage();
  await page.setContent('<title>observed failover</title>');
  if (await page.title() !== 'observed failover') throw new Error('browser assertion failed');
  await browser.close();
  console.log('OBSERVED_FAILOVER_FIREFOX_EXECUTED');
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
    ;;
  observed-lookalike-rejected)
    warm_observed_control
    write_observed_layout 'resolute-security resolute'
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/lookalike-setup.log
    grep -q 'profile=unsupported reason=unsupported-suite-source-layout' /tmp/lookalike-setup.log
    grep -q 'APT mirror profile unsupported/target absent; using existing setup.' /tmp/lookalike-setup.log
    ! grep -q 'APT-MIRROR stage=download-retry' /tmp/lookalike-setup.log
    grep -q 'Direct-runner setup outcome: stage=ready exit=0' /tmp/lookalike-setup.log
    test "$(dpkg-query -W -f='${Status}' lsof)" = 'install ok installed'
    echo OBSERVED_LOOKALIKE_LEGACY_ONLY
    ;;
  observed-unsafe-rejected)
    write_observed_layout
    sed -i '0,/Types: deb/s//Types: deb\n folded-value/' /etc/apt/sources.list.d/ubuntu.sources
    echo 'Allow-Insecure: yes' >> /etc/apt/sources.list.d/ubuntu.sources
    status=0
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/unsafe-setup.log || status=$?
    test "$status" = 64
    grep -q 'APT-MIRROR unsafe source; refusing acquisition' /tmp/unsafe-setup.log
    grep -q 'Direct-runner setup outcome: stage=mirror-profile-and-acquisition exit=64' /tmp/unsafe-setup.log
    ! grep -q 'APT mirror profile unsupported/target absent; using existing setup.' /tmp/unsafe-setup.log
    ! grep -q 'Direct-runner stage: apt-update' /tmp/unsafe-setup.log
    ! grep -q 'Direct-runner stage: playwright-install-deps' /tmp/unsafe-setup.log
    ! grep -q 'Direct-runner stage: ready' /tmp/unsafe-setup.log
    ! dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'
    echo OBSERVED_UNSAFE_REJECTED
    ;;
  observed-total-failure-no-legacy)
    warm_observed_control
    printf '%s\n' 'Direct-runner stage: ready' > /tmp/outage-forbidden-control.log
    if assert_no_outage_phase /tmp/outage-forbidden-control.log \
      > /tmp/outage-forbidden-control.stdout 2> /tmp/outage-forbidden-control.stderr; then
      exit 1
    fi
    test ! -s /tmp/outage-forbidden-control.stdout
    grep -Fxq 'Forbidden outage outcome observed: Direct-runner stage: ready' \
      /tmp/outage-forbidden-control.stderr
    echo OUTAGE_FORBIDDEN_OUTCOME_NEGATIVE_CONTROL
    printf '%s\n' \
      'APT-MIRROR stage=install-no-download exit=100' \
      'APT-MIRROR stage=install-no-download exit=100' \
      > /tmp/outage-failed-install-control.log
    if assert_no_outage_phase /tmp/outage-failed-install-control.log \
      > /tmp/outage-failed-install-control.stdout 2> /tmp/outage-failed-install-control.stderr; then
      exit 1
    fi
    test ! -s /tmp/outage-failed-install-control.stdout
    grep -Fxq 'Forbidden outage outcome observed: APT-MIRROR stage=install-no-download' \
      /tmp/outage-failed-install-control.stderr
    echo OUTAGE_FAILED_INSTALL_NEGATIVE_CONTROL
    echo OBSERVED_TOTAL_FAILURE_CONTROL_COMPLETE
    write_observed_layout
    start_first_mirror 1
    status=0
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/total-failure-setup.log || status=$?
    case "$status" in 100|124) ;; *) exit 64 ;; esac
    grep -q 'APT-MIRROR retry-evidence=' /tmp/total-failure-setup.log
    grep -Eq 'APT-MIRROR stage=(retry-update|download-retry) exit=(100|124)' /tmp/total-failure-setup.log
    grep -q 'APT-MIRROR runner-setup archive-unavailable stage=retry-update' /tmp/total-failure-setup.log
    assert_no_outage_phase /tmp/total-failure-setup.log
    if grep -Eq 'Direct-runner stage: (playwright-install-deps|ready)|OBSERVED_FAILOVER_FIREFOX_EXECUTED|APT mirror profile unsupported/target absent; using existing setup.' /tmp/total-failure-setup.log; then
      echo 'total-failure control reached a forbidden installation, legacy, browser, or ready outcome' >&2
      exit 1
    fi
    if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
      echo 'total-failure control installed its missing probe package' >&2
      exit 1
    fi
    grep -q OBSERVED_FIRST_MIRROR_PACKAGE_STALL /tmp/first-mirror.log
    grep -q OBSERVED_ALTERNATIVE_BLOCKED /tmp/first-mirror.log
    echo "OBSERVED_TOTAL_FAILURE_VERIFIED exit=$status"
    ;;
  observed-partial-fallback|observed-base-only-fallback)
    warm_observed_control
    echo OBSERVED_PARTIAL_FALLBACK_CONTROL_COMPLETE
    failed_pocket=backports
    if [ "$1" = observed-base-only-fallback ]; then failed_pocket=updates; fi
    write_observed_layout
    start_first_mirror
    start_partial_alternative "$failed_pocket"
    if [ "$1" = observed-base-only-fallback ]; then
      verify_base_only_required_transaction
      if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
        echo 'FIXTURE_PROVISIONING_FAILURE base-only simulation installed the probe package' >&2
        exit 80
      fi
      echo BASE_ONLY_REQUIRED_PACKAGE_STILL_MISSING
    fi
    status=0
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh \
      2>&1 | tee /tmp/partial-fallback-setup.log || status=$?
    test "$status" = 100
    grep -q "PARTIAL_ALTERNATIVE_${failed_pocket^^}_503" /tmp/partial-alternative.log
    grep -q 'stage=retry-update exit=100' /tmp/partial-fallback-setup.log
    grep -q "resolute-$failed_pocket/InRelease" /tmp/partial-fallback-setup.log
    # The actual native refusal must require the retained-candidate distinction.
    python3 - <<'PY'
from pathlib import Path
import sys
sys.path.insert(0, '/fixture/scripts/ci')
from ubuntu_mirror_download import archive_unavailable_evidence
log=Path('/tmp/partial-fallback-setup.log').read_text()
stage=log.split('APT-MIRROR stage=retry-update started=',1)[1].split(
    'APT-MIRROR stage=retry-update exit=',1)[0]
if not archive_unavailable_evidence('retry-update',100,stage):
    raise SystemExit('partial fixture did not isolate a native service refusal')
if archive_unavailable_evidence('retry-update',100,stage,required_candidates_available=True):
    raise SystemExit('partial fixture ignored the satisfiable required transaction')
print('PARTIAL_REQUIRED_SOURCE_DISTINCTION_VERIFIED')
PY
    if grep -q 'runner-setup archive-unavailable' /tmp/partial-fallback-setup.log; then exit 1; fi
    assert_no_outage_phase /tmp/partial-fallback-setup.log
    echo OBSERVED_PARTIAL_FALLBACK_RETAINED_NATIVE_FAILURE
    ;;
  nonroot-success|nonroot-unavailable)
    echo NONROOT_SNAPSHOT_CHECK
    stage_firefox_pool "$1"
    # Discard planning state so setup must acquire its own authenticated lists and archives.
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb
    if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then exit 1; fi
    echo NONROOT_COLD_INSTALL
    runuser -u runner -- env E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh
    for package in lsof libcairo2-dev; do
      test "$(dpkg-query -W -f='${Status}' "$package")" = 'install ok installed'
    done
    echo NONROOT_PACKAGES_VERIFIED
    test "$(stat -c %u /home/runner/.cache/ms-playwright)" = "$(id -u runner)"
    cd /fixture/client
    runuser -u runner -- node - <<'NODE'
const { firefox } = require('playwright');
(async () => {
  if (process.getuid() === 0) throw new Error('nonroot runner required');
  const browser = await firefox.launch({headless: true});
  const page = await browser.newPage();
  await page.setContent('<title>nonroot direct-runner</title>');
  if (await page.title() !== 'nonroot direct-runner') throw new Error('browser assertion failed');
  await browser.close();
  const fs = require('node:fs');
  const cache = '/home/runner/.cache/ms-playwright';
  const executable = fs.realpathSync(firefox.executablePath());
  const revision = /^\/firefox-(\d+)\//.exec(executable.slice(cache.length))?.[1];
  const locked = require('./node_modules/playwright-core/browsers.json').browsers.find(b => b.name === 'firefox').revision;
  if (!executable.startsWith(cache + '/') || revision !== locked) throw new Error('unexpected Firefox');
  console.log('INDEPENDENT_NONROOT_FIREFOX_EXECUTED', process.getuid(), fs.statSync(cache).uid, revision, locked);
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
    ;;
  nonroot-playwright-slow)
    bash /fixture/scripts/tests/fixtures/direct-runner-os/nonroot-playwright-slow.sh
    ;;
  success)
    bash /fixture/scripts/setup-direct-runner-os.sh
    # Independent producer/consumer evidence: dpkg state plus a real browser.
    for package in lsof libcairo2-dev; do
      test "$(dpkg-query -W -f='${Status}' "$package")" = 'install ok installed'
    done
    cd /fixture/client
    node - <<'NODE'
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({headless: true});
  const page = await browser.newPage();
  await page.setContent('<title>direct-runner regression</title>');
  if (await page.title() !== 'direct-runner regression') throw new Error('browser assertion failed');
  await browser.close();
  console.log('INDEPENDENT_BROWSER_EXECUTED');
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
    ;;
  unavailable|slow)
    # Only the disposable container's source configuration changes. No host DNS,
    # network rules, security policy or package database is touched.
    dpkg --remove --force-depends lsof >/dev/null 2>&1 || true
    if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
      echo 'Fixture failed to establish the missing-package precondition.' >&2
      exit 1
    fi
    echo 'REQUIRED_PACKAGE_PRECONDITION_MISSING lsof'
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*
    if [ "$1" = slow ]; then
      python3 -u - <<'PY' &
import socket, threading, time
server = socket.socket()
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(('127.0.0.1', 18080))
server.listen()
print('SLOW_SOURCE_LISTENING', flush=True)
while True:
    connection, _ = server.accept()
    def hang(c):
        if c.recv(1):
            print('SLOW_SOURCE_REQUEST', flush=True)
            time.sleep(300)
        c.close()
    threading.Thread(target=hang, args=(connection,), daemon=True).start()
PY
      # Wait for real socket availability, not a fixed scheduling assumption.
      python3 - <<'PY'
import socket, time
for _ in range(100):
    try:
        socket.create_connection(('127.0.0.1', 18080), timeout=.1).close()
        break
    except OSError:
        time.sleep(.05)
else:
    raise RuntimeError('slow source did not start')
PY
      source_url=http://127.0.0.1:18080
    else
      source_url=http://127.0.0.1:18081
    fi
    echo "Isolated package source=$source_url"
    echo "deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $source_url resolute main" > /etc/apt/sources.list
    E2E_OS_BUDGET_SECONDS=15 bash /fixture/scripts/setup-direct-runner-os.sh
    ;;
  prepared-inputs-missing|prepared-inputs-mismatched)
    if [ "$1" = prepared-inputs-missing ]; then
      rm /prepared/manifest.json
    else
      printf 'corrupted prepared input\n' >> /prepared/debs/$(basename "$(find /prepared/debs -name '*.deb' -print -quit)")
    fi
    warm_observed_control
    echo 'fixture incorrectly accepted unusable prepared evidence' >&2
    exit 1
    ;;
  missing|missing-unusable-browser)
    # Keep the real acquisition and setup path, but remove lsof immediately
    # after each APT package transaction to model an incomplete installation.
    unusable=0
    if [ "$1" = missing-unusable-browser ]; then unusable=1; fi
    prepare_runtime chromium "$unusable"
    dpkg --remove --force-depends lsof
    test -d "$PLAYWRIGHT_BROWSERS_PATH"
    rm -f /var/cache/apt/archives/lsof_*.deb /prepared/debs/lsof_*.deb
    cat > /etc/apt/apt.conf.d/99fixture-missing-package <<'EOF'
DPkg::Post-Invoke { "dpkg --remove --force-depends lsof >/dev/null 2>&1 || true"; };
EOF
    echo MISSING_DEPENDENCY_CONTROL
    status=0
    bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/missing-dependency-setup.log || status=$?
    test "$status" = 1
    grep -q 'Required OS package is not installed: lsof' /tmp/missing-dependency-setup.log
    ! grep -q 'runner-setup archive-unavailable' /tmp/missing-dependency-setup.log
    ! grep -q 'Direct-runner stage: ready' /tmp/missing-dependency-setup.log
    exit "$status"
    ;;
  *) exit 64 ;;
esac
