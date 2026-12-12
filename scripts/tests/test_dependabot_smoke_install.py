"""Execute the shipped install step with a controlled npm process boundary."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class DependabotSmokeInstallTest(unittest.TestCase):
    def run_case(self, mode, smoke_exit=0):
        with tempfile.TemporaryDirectory(prefix='dependabot-install-') as directory:
            root = Path(directory)
            (root / 'bin').mkdir()
            npm = root / 'bin/npm'
            npm.write_text('''#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$TRACE/npm"
attempt=$(wc -l < "$TRACE/npm")
case "$*" in
  'ci --prefix scripts/tests --ignore-scripts --no-audit --no-fund') ;;
  *) exit 98 ;;
esac
if [ "$MODE" = deterministic ]; then
  echo 'npm error code EUSAGE'
  echo 'npm error package.json and package-lock.json are not in sync'
  exit 1
fi
if [ "$MODE" = other-registry ]; then
  echo 'npm error code EIDLETIMEOUT'
  echo 'npm error Idle timeout reached for unrelated.example:443'
  exit 1
fi
if [ "$MODE" = persistent ] || { [ "$MODE" = transient ] && [ "$attempt" -eq 1 ]; }; then
  echo 'npm error code EIDLETIMEOUT'
  echo 'npm error Idle timeout reached for registry.npmjs.org:443'
  exit 1
fi
''')
            npm.chmod(0o755)
            workflow = (ROOT / '.github/workflows/ci-dependabot-docker-selection.yml').read_text()
            install = workflow.split('      - name: Install smoke harness dependencies\n', 1)[1]
            command = install.split('        run: ', 1)[1].splitlines()[0]
            self.assertEqual(command, 'bash scripts/ci/install-dependabot-smoke-harness.sh')
            # A real shell applies the workflow's success-only downstream rule.
            command += '\nprintf "smoke\\n" >> "$TRACE/smoke"\nexit "$SMOKE_EXIT"\n'
            env = {**os.environ, 'PATH': str(root / 'bin') + os.pathsep + os.environ['PATH'],
                   'TRACE': str(root), 'MODE': mode, 'SMOKE_EXIT': str(smoke_exit)}
            result = subprocess.run(['bash', '-euo', 'pipefail', '-c', command], cwd=ROOT,
                                    env=env, capture_output=True, text=True, timeout=8)
            attempts = (root / 'npm').read_text().splitlines()
            smoke = (root / 'smoke').read_text().splitlines() if (root / 'smoke').exists() else []
            return result, len(attempts), smoke

    def test_temporary_registry_timeout_retries_once_and_admits_smoke_once(self):
        result, attempts, smoke = self.run_case('transient')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(attempts, 2)
        self.assertEqual(smoke, ['smoke'])
        self.assertIn('registry idle timeout', result.stderr)

    def test_persistent_registry_timeout_is_a_setup_failure(self):
        result, attempts, smoke = self.run_case('persistent')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(attempts, 2)
        self.assertEqual(smoke, [])
        self.assertIn('harness install failed', result.stderr)

    def test_deterministic_or_unrelated_failure_is_not_retried(self):
        for mode in ('deterministic', 'other-registry'):
            with self.subTest(mode=mode):
                result, attempts, smoke = self.run_case(mode)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(attempts, 1)
                self.assertEqual(smoke, [])

    def test_success_does_not_retry_and_smoke_failure_stays_failed(self):
        result, attempts, smoke = self.run_case('healthy', smoke_exit=23)
        self.assertEqual(result.returncode, 23)
        self.assertEqual(attempts, 1)
        self.assertEqual(smoke, ['smoke'])


if __name__ == '__main__':
    unittest.main()
