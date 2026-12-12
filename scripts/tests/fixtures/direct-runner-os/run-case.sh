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
  # Prove the old live warm-up resource is unavailable, then forbid acquisition
  # while installing only the package bytes authenticated during provisioning.
  if curl --silent --show-error --proxy http://127.0.0.1:9 --connect-timeout 1 --max-time 2 \
    https://archive.ubuntu.com/ubuntu/dists/resolute/InRelease >/dev/null 2>&1; then
    echo 'fixture failed to make the live warm-up resource unavailable' >&2
    exit 80
  fi
  echo PREPARED_PUBLIC_WARMUP_UNAVAILABLE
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
}

warm_observed_control() {
  prepare_runtime firefox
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

warm_microsoft_control() {
  # The warm-up is fixture provisioning, not the behavior under test. Use the
  # authenticated Ubuntu endpoints here so a transient/plain-HTTP egress
  # restriction cannot consume the scenario's production acquisition budget.
  sed -i 's#http://archive.ubuntu.com/#https://archive.ubuntu.com/#g; s#http://security.ubuntu.com/#https://security.ubuntu.com/#g' \
    /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true
  E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh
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
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* /var/cache/apt/archives/*.deb
}

write_observed_layout() {
  local security_suites=${1:-resolute-security}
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
    http://us-east-2.ec2.archive.ubuntu.com/ubuntu/ \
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
  echo '127.0.0.1 us-east-2.ec2.archive.ubuntu.com' >> /etc/hosts
  echo 'Acquire::http::Proxy::us-east-2.ec2.archive.ubuntu.com "DIRECT";' >> /etc/apt/apt.conf.d/80fixture-proxy
  if [ "$block_alternative" = 1 ]; then
    echo 'Acquire::https::Proxy::archive.ubuntu.com "http://127.0.0.1:18083";' >> /etc/apt/apt.conf.d/80fixture-proxy
  fi
  BLOCK_ALTERNATIVE="$block_alternative" \
    python3 -u /fixture/scripts/tests/fixtures/direct-runner-os/first-mirror-stall.py > /tmp/first-mirror.log 2>&1 &
  proxy_pid=$!
  trap 'cat /tmp/first-mirror.log; kill "$proxy_pid" 2>/dev/null || true' EXIT
  for _ in {1..100}; do grep -q OBSERVED_FIRST_MIRROR_LISTENING /tmp/first-mirror.log && break; sleep .05; done
  grep -q OBSERVED_FIRST_MIRROR_LISTENING /tmp/first-mirror.log
}

start_partial_alternative() {
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
    -subj /CN=archive.ubuntu.com -addext 'subjectAltName=DNS:archive.ubuntu.com' \
    -keyout /tmp/archive-fixture.key -out /usr/local/share/ca-certificates/archive-fixture.crt \
    >/dev/null 2>&1
  cp /usr/local/share/ca-certificates/archive-fixture.crt /tmp/archive-fixture.crt
  update-ca-certificates >/dev/null
  echo '127.0.0.1 archive.ubuntu.com' >> /etc/hosts
  echo 'Acquire::https::Proxy::archive.ubuntu.com "DIRECT";' >> /etc/apt/apt.conf.d/80fixture-proxy
  python3 -u /fixture/scripts/tests/fixtures/direct-runner-os/partial-alternative.py \
    > /tmp/partial-alternative.log 2>&1 &
  partial_pid=$!
  trap 'cat /tmp/first-mirror.log /tmp/partial-alternative.log; kill "$proxy_pid" "$partial_pid" 2>/dev/null || true' EXIT
  for _ in {1..100}; do grep -q PARTIAL_ALTERNATIVE_LISTENING /tmp/partial-alternative.log && break; sleep .05; done
  grep -q PARTIAL_ALTERNATIVE_LISTENING /tmp/partial-alternative.log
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
  python3 -u /tmp/microsoft-403.py >/tmp/microsoft-source.log 2>&1 &
  microsoft_pid=$!
  trap 'cat /tmp/microsoft-source.log; kill "$microsoft_pid" 2>/dev/null || true' EXIT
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

case "$1" in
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
  microsoft-unrelated-403)
    warm_microsoft_control
    # Reuse this provisioned container for the overlap and stale-catalog
    # controls before the successful unrelated-source acquisition.
    start_microsoft_refusal 3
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
    write_observed_layout
    test "$(curl --silent --output /dev/null --write-out '%{http_code}' \
      https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/InRelease)" = 403
    grep -q 'MICROSOFT_SOURCE_REQUEST /ubuntu/26.04/prod/dists/resolute/InRelease' /tmp/microsoft-source.log
    status=0
    E2E_BROWSER=firefox E2E_OS_BUDGET_SECONDS=30 bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-unproven.log || status=$?
    test "$status" -ne 0
    grep -q 'proof=microsoft-source-independence status=failed reason=required-package-overlap' /tmp/microsoft-unproven.log
    ! grep -q 'Direct-runner stage: ready' /tmp/microsoft-unproven.log
    echo MICROSOFT_UNPROVEN_403_REJECTED

    write_microsoft_catalog 0 1
    : > /tmp/microsoft-source.log
    status=0
    E2E_BROWSER=firefox E2E_OS_BUDGET_SECONDS=30 bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-stale.log || status=$?
    test "$status" -ne 0
    grep -q 'MICROSOFT_SOURCE_RESPONSE 403 .*/InRelease' /tmp/microsoft-source.log
    grep -q 'proof=microsoft-source-independence status=started trigger=observed-403' /tmp/microsoft-stale.log
    ! grep -q 'proof=microsoft-source-independence status=established' /tmp/microsoft-stale.log
    ! grep -q 'Direct-runner stage: ready' /tmp/microsoft-stale.log
    echo MICROSOFT_STALE_403_REJECTED

    write_microsoft_catalog
    : > /tmp/microsoft-source.log
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/microsoft-setup.log
    grep -q 'proof=microsoft-source-independence status=established' /tmp/microsoft-setup.log
    grep -q 'source=microsoft-ubuntu-26.04-prod role=excluded-from-private-resolution' /tmp/microsoft-setup.log
    if ! grep -q 'MICROSOFT_SOURCE_REQUEST .*/InRelease' /tmp/microsoft-source.log; then
      echo 'fixture expected the real APT InRelease request' >&2; exit 1
    fi
    if ! grep -q 'MICROSOFT_SOURCE_RESPONSE 403 .*/InRelease' /tmp/microsoft-source.log; then
      echo 'fixture expected the real APT 403 response' >&2; exit 1
    fi
    grep -q 'MICROSOFT_SOURCE_REQUEST .*/Release.gpg' /tmp/microsoft-source.log
    test "$(dpkg-query -W -f='${Status}' lsof)" = 'install ok installed'
    grep -q 'Direct-runner setup outcome: stage=ready exit=0' /tmp/microsoft-setup.log
    echo MICROSOFT_UNRELATED_403_READY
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
  observed-partial-fallback)
    warm_observed_control
    echo OBSERVED_PARTIAL_FALLBACK_CONTROL_COMPLETE
    write_observed_layout
    start_first_mirror
    start_partial_alternative
    status=0
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh \
      2>&1 | tee /tmp/partial-fallback-setup.log || status=$?
    test "$status" = 100
    grep -q 'PARTIAL_ALTERNATIVE_BACKPORTS_503' /tmp/partial-alternative.log
    grep -q 'stage=retry-update exit=100' /tmp/partial-fallback-setup.log
    grep -q 'resolute-backports/InRelease' /tmp/partial-fallback-setup.log
    if grep -q 'runner-setup archive-unavailable' /tmp/partial-fallback-setup.log; then exit 1; fi
    assert_no_outage_phase /tmp/partial-fallback-setup.log
    echo OBSERVED_PARTIAL_FALLBACK_RETAINED_NATIVE_FAILURE
    ;;
  nonroot-success)
    runuser -u runner -- env E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh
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
  console.log('INDEPENDENT_NONROOT_FIREFOX_EXECUTED');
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
