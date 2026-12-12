#!/usr/bin/env bash
# Sourced only by the disposable native APT fixture after its shared helpers.

write_west_observed_layout() {
  write_observed_layout resolute-security us-west-2.ec2.archive.ubuntu.com
  python3 - <<'PY'
from pathlib import Path
import hashlib
import json
import subprocess
capture=json.loads(Path('/fixture/scripts/tests/fixtures/direct-runner-os/west-runner-capture.json').read_text())
if capture['sources']['withheld'] or capture['mirrors']['withheld']:
    raise SystemExit('west fixture requires the complete captured source declaration')
rows=capture['sources']['observed']
if len(rows)!=2 or len(capture['mirrors']['observed'])!=3:
    raise SystemExit('west fixture requires the exact observed paragraph and mirror count')
sources='\n\n'.join(
    'Types: '+row['types']+'\nURIs: '+' '.join(row['uris'])
    +'\nSuites: '+' '.join(row['suites'])
    +'\nComponents: '+' '.join(row['components'])
    +'\nSigned-By: '+row['signedBy'] for row in rows)+'\n'
mirrors=''.join(row['uri']+'\tpriority:'+row['priority']+'\n'
                for row in capture['mirrors']['observed'])
if hashlib.sha256(mirrors.encode()).hexdigest()!=capture['mirrors']['sha256']:
    raise SystemExit('west fixture does not reproduce the captured ordered mirror bytes')
keyring=Path(capture['keyring']['path'])
if hashlib.sha256(keyring.read_bytes()).hexdigest()!=capture['keyring']['sha256']:
    raise SystemExit('west fixture keyring differs from the hosted capture')
for path,content in (('/etc/apt/sources.list.d/ubuntu.sources',sources),
                     ('/etc/apt/apt-mirrors.txt',mirrors)):
    subprocess.run(['tee',path],input=content,text=True,stdout=subprocess.DEVNULL,check=True)
print('WEST_CAPTURED_LAYOUT_VERIFIED',flush=True)
PY
}

west_firefox_test_handoff() {
  cd /fixture/client
  node - <<'NODE'
const { firefox } = require('playwright');
(async () => {
  const browser = await firefox.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent('<title>west native Firefox handoff</title>');
  if (await page.title() !== 'west native Firefox handoff') throw new Error('Firefox handoff failed');
  await browser.close();
  console.log('WEST_FIREFOX_TEST_HANDOFF_EXECUTED');
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
}

run_west_control() {
  local scenario=$1 block_candidate=0 stall_packages=1 status=0 invalid_candidate=0
  case "$scenario" in
    observed-west-primary-ready) stall_packages=0 ;;
    observed-west-failover) ;;
    observed-west-failed-candidate) block_candidate=1 ;;
    observed-west-missing-candidate|observed-west-unsuitable-candidate) invalid_candidate=1 ;;
    *) echo 'Unknown west native control' >&2; exit 64 ;;
  esac
  warm_observed_control
  echo WEST_SETUP_CONTROL_COMPLETE
  write_west_observed_layout
  if [ "$invalid_candidate" = 1 ]; then
    python3 - "$scenario" <<'PY'
from pathlib import Path
import subprocess
import sys
path=Path('/etc/apt/apt-mirrors.txt')
lines=path.read_text().splitlines()
if sys.argv[1]=='observed-west-missing-candidate':
    lines=lines[:1]
else:
    lines[1]=lines[1].replace('https://archive.ubuntu.com/ubuntu/',
                            'https://security.ubuntu.com/ubuntu/')
subprocess.run(['tee',str(path)],input='\n'.join(lines)+'\n',text=True,
               stdout=subprocess.DEVNULL,check=True)
PY
  fi
  start_first_mirror "$block_candidate" us-west-2.ec2.archive.ubuntu.com "$stall_packages"
  sha256sum /etc/apt/sources.list.d/ubuntu.sources /etc/apt/apt-mirrors.txt \
    /usr/share/keyrings/ubuntu-archive-keyring.gpg > /tmp/west-source-before.sha256
  local before_dpkg
  before_dpkg=$(sha256sum /var/lib/dpkg/status | cut -d ' ' -f1)
  if [ "$invalid_candidate" = 1 ]; then
    echo WEST_NEGATIVE_TEST_ONLY_BUDGET_SECONDS=120
    E2E_BROWSER=firefox E2E_OS_BUDGET_SECONDS=120 \
      bash /fixture/scripts/setup-direct-runner-os.sh 2>&1 | tee /tmp/west-setup.log || status=$?
  else
    E2E_BROWSER=firefox bash /fixture/scripts/setup-direct-runner-os.sh \
      2>&1 | tee /tmp/west-setup.log || status=$?
  fi
  sha256sum -c /tmp/west-source-before.sha256
  echo WEST_HOST_SOURCES_AND_KEYRING_UNCHANGED
  if [ "$invalid_candidate" = 1 ]; then
    test "$status" = 124
    grep -q 'profile=unsupported reason=not-observed-ranked-pool-with-existing-next-candidate' /tmp/west-setup.log
    grep -q 'APT mirror profile unsupported/target absent; using existing setup.' /tmp/west-setup.log
    grep -q 'Required OS package is not installed: lsof' /tmp/west-setup.log
    grep -q 'OBSERVED_FIRST_MIRROR_PACKAGE_STALL' /tmp/first-mirror.log
    grep -Eq 'Direct-runner setup outcome: .*exit=124 .*aggregate-budget=120s' /tmp/west-setup.log
    if grep -q 'APT-MIRROR stage=' /tmp/west-setup.log; then exit 1; fi
    test "$(sha256sum /var/lib/dpkg/status | cut -d ' ' -f1)" = "$before_dpkg"
    echo "WEST_INELIGIBLE_CANDIDATE_NATIVE_FAILURE scenario=$scenario exit=$status"
  else
    grep -q 'APT-MIRROR profile=west-resolute-priority1 ' /tmp/west-setup.log
    if [ "$scenario" = observed-west-failed-candidate ]; then
      test "$status" = 100
      grep -q 'OBSERVED_FIRST_MIRROR_PACKAGE_STALL' /tmp/first-mirror.log
      grep -q 'OBSERVED_ALTERNATIVE_BLOCKED archive.ubuntu.com:443' /tmp/first-mirror.log
      grep -q 'APT-MIRROR stage=retry-update exit=100' /tmp/west-setup.log
      assert_no_outage_phase /tmp/west-setup.log
      test "$(sha256sum /var/lib/dpkg/status | cut -d ' ' -f1)" = "$before_dpkg"
      echo WEST_FAILED_CANDIDATE_NATIVE_FAILURE
    else
      test "$status" = 0
      test "$(dpkg-query -W -f='${Status}' lsof)" = 'install ok installed'
      test "$(grep -c 'APT-MIRROR stage=install-no-download exit=0' /tmp/west-setup.log)" = 1
      grep -q 'Direct-runner setup outcome: stage=ready exit=0' /tmp/west-setup.log
      if [ "$scenario" = observed-west-primary-ready ]; then
        grep -q 'APT-MIRROR stage=download-first exit=0' /tmp/west-setup.log
        grep -q 'OBSERVED_FIRST_MIRROR_PACKAGE_COMPLETE' /tmp/first-mirror.log
        grep -Eq 'http://us-west-2.ec2.archive.ubuntu.com/ubuntu.*lsof' /tmp/west-setup.log
        if grep -Eq 'APT-MIRROR stage=(retry-update|download-retry)' /tmp/west-setup.log; then exit 1; fi
        echo WEST_PRIMARY_NATIVE_BYTES_INSTALLED_WITHOUT_RETRY
      else
        grep -q 'OBSERVED_FIRST_MIRROR_PACKAGE_STALL' /tmp/first-mirror.log
        grep -q 'APT-MIRROR stage=download-first exit=124' /tmp/west-setup.log
        test "$(grep -c 'APT-MIRROR stage=retry-update started=' /tmp/west-setup.log)" = 1
        test "$(grep -c 'APT-MIRROR stage=download-retry exit=0' /tmp/west-setup.log)" = 1
        grep -Eq 'https://archive.ubuntu.com/ubuntu.*lsof' /tmp/west-setup.log
        echo WEST_CONFIGURED_CANDIDATE_NATIVE_BYTES_INSTALLED
      fi
      west_firefox_test_handoff
      return
    fi
  fi
  if dpkg-query -W -f='${Status}' lsof 2>/dev/null | grep -q 'install ok installed'; then
    echo 'West negative control installed its missing package' >&2; exit 1
  fi
  if grep -Eq 'Direct-runner stage: (playwright-install-deps|playwright-browser|ready)|"browserEngine":"firefox"|WEST_FIREFOX_TEST_HANDOFF' /tmp/west-setup.log; then
    echo 'West negative control reached Firefox or readiness' >&2; exit 1
  fi
  echo "WEST_REQUIRED_PACKAGE_MISSING_NO_FIREFOX scenario=$scenario"
}
