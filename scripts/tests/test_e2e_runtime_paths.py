"""Run container path initialization and native missing-tool startup diagnostics."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]


class RuntimePaths(unittest.TestCase):
    def test_checkout_local_path_does_not_use_host_workspace(self):
        action = yaml.safe_load((ROOT / '.github/actions/setup-e2e-deps/action.yml').read_text())
        step = next(s for s in action['runs']['steps'] if s['name'] == 'Add local node_modules/.bin to PATH')
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'github-path'
            result = subprocess.run(['bash', '-euc', step['run']], cwd=directory,
                env=dict(os.environ, GITHUB_PATH=str(output), GITHUB_WORKSPACE='/host/not-mounted'),
                capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(output.read_text(), str(Path(directory).resolve() / 'node_modules/.bin') + '\n')

    def test_report_paths_follow_the_native_checkout(self):
        workflow = yaml.safe_load((ROOT / '.github/workflows/ci-test-e2e.yml').read_text())
        job = workflow['jobs']['e2e-test']
        step = next(s for s in job['steps'] if s['name'] == 'Initialize execution evidence')
        command = step['run'].replace('${{ matrix.project }}', 'basic')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'client').mkdir()
            shutil.copy(ROOT / 'client/package-lock.json', root / 'client/package-lock.json')
            output = root / 'github-env'
            result = subprocess.run(['bash', '-euc', command], cwd=root,
                env=dict(os.environ, GITHUB_ENV=str(output), GITHUB_WORKSPACE='/host/not-mounted',
                         E2E_EXECUTION_ID='123-2', E2E_PROJECT='basic', E2E_BROWSER='chromium'),
                capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            values = dict(line.split('=', 1) for line in output.read_text().splitlines())
            self.assertEqual(set(values), {'E2E_EXECUTION_REPORT', 'E2E_EXPECTED_COLLECTION', 'E2E_BROWSER_RUNTIME_REPORT'})
            for value in values.values():
                self.assertEqual(Path(value).parent, root / 'job_logs')
            self.assertEqual(json.loads((root / 'job_logs/execution-context.json').read_text())['ciShard'], 'basic')

    def test_missing_pm2_is_identified_without_service_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'scripts/ci').mkdir(parents=True)
            (root / 'job_logs').mkdir()
            (root / 'bin').mkdir()
            for name in ['bash', 'python3', 'node', 'mkdir', 'mktemp', 'rm', 'dirname']:
                (root / 'bin' / name).symlink_to(shutil.which(name))
            for name in ['run-e2e-startup.sh', 'run-bounded-e2e.py', 'verify-startup-evidence.py']:
                shutil.copy(ROOT / 'scripts/ci' / name, root / 'scripts/ci' / name)
            shutil.copy(ROOT / 'scripts/ci-e2e-start.sh', root / 'scripts/ci-e2e-start.sh')
            (root / 'job_logs/execution-context.json').write_text(json.dumps({
                'startedAt': datetime.now(timezone.utc).isoformat(), 'executionId': '123-2', 'project': 'basic'}))
            env = dict(os.environ, PATH=str(root / 'bin'), E2E_EXECUTION_ID='123-2', E2E_PROJECT='basic')
            result = subprocess.run([shutil.which('bash'), 'scripts/ci/run-e2e-startup.sh'],
                cwd=root, env=env, capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 1, result.stderr)
            evidence = json.loads((root / 'job_logs/basic-startup-status.json').read_text())
            self.assertEqual(evidence['prerequisite'], 'pm2')
            self.assertEqual(evidence['attempt'], 2)
            self.assertEqual(evidence['exit_code'], 1)
            self.assertNotIn('Required startup executable', result.stdout + result.stderr)
            checked = subprocess.run([shutil.which('python3'), 'scripts/ci/verify-startup-evidence.py'],
                cwd=root, env=env, capture_output=True, text=True, timeout=5)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
            evidence['prerequisite'] = 'untrusted service output'
            for path in ['basic-startup-status.json', 'setup-services-basic.log']:
                (root / 'job_logs' / path).write_text(json.dumps(evidence))
            rejected = subprocess.run([shutil.which('python3'), 'scripts/ci/verify-startup-evidence.py'],
                cwd=root, env=env, capture_output=True, text=True, timeout=5)
            self.assertEqual(rejected.returncode, 1)


if __name__ == '__main__':
    unittest.main()
