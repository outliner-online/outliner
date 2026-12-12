"""Run container path initialization and native missing-tool startup diagnostics."""
from datetime import datetime, timezone
import copy
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('negative_admission', ROOT / 'scripts/ci/verify-runtime-negative-admission.py')
negative = importlib.util.module_from_spec(spec)
spec.loader.exec_module(negative)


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

    def test_control_path_removes_only_pm2_without_changing_original_tools(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tools = root / 'tools'
            tools.mkdir()
            (tools / 'pm2').symlink_to(shutil.which('python3'))
            (tools / 'python3').symlink_to(shutil.which('python3'))
            original = str(tools) + os.pathsep + os.environ['PATH']
            links = root / 'links'
            links.mkdir()
            controlled = negative.without_pm2(original, links)
            self.assertIsNone(shutil.which('pm2', path=controlled))
            self.assertEqual(shutil.which('pm2', path=original), str(tools / 'pm2'))
            for name in ['python3', 'bash', 'node']:
                self.assertEqual(Path(shutil.which(name, path=controlled)).resolve(),
                                 Path(shutil.which(name, path=original)).resolve())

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
            absent = [root / ('job_logs/' + name) for name in
                      ['basic-startup-completed.json', 'native-runtime-tests.json', 'admission.json']]
            negative.require_failed_startup(evidence, env, *absent)
            for field, value in [('prerequisite', 'node'), ('phase', 'readiness'), ('exit_code', 2),
                                 ('attempt', 1), ('attempt_intervals', []), ('cleanup_finished_seconds', -1),
                                 ('remaining_processes', [dict(pid=1, ppid=0, state='S')])]:
                changed = copy.deepcopy(evidence)
                changed[field] = value
                with self.subTest(field=field), self.assertRaises(ValueError):
                    negative.require_failed_startup(changed, env, *absent)
            for path in absent:
                path.write_text('{}')
                with self.subTest(path=path.name), self.assertRaises(ValueError):
                    negative.require_failed_startup(evidence, env, *absent)
                path.unlink()
            evidence['prerequisite'] = 'untrusted service output'
            for path in ['basic-startup-status.json', 'setup-services-basic.log']:
                (root / 'job_logs' / path).write_text(json.dumps(evidence))
            rejected = subprocess.run([shutil.which('python3'), 'scripts/ci/verify-startup-evidence.py'],
                cwd=root, env=env, capture_output=True, text=True, timeout=5)
            self.assertEqual(rejected.returncode, 1)


if __name__ == '__main__':
    unittest.main()
