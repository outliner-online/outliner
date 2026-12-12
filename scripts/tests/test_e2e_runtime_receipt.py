"""Native receipt CLI protocol controls; fixture JSON is not live browser evidence."""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class NativeReceipt(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.logs = self.root / 'job_logs'
        self.logs.mkdir()
        for command in [['git', 'init', '-q'], ['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
                         'commit', '--allow-empty', '-qm', 'Fixture checkout']]:
            subprocess.run(command, cwd=self.root, check=True, capture_output=True)
        self.sha = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=self.root, text=True).strip()
        self.env = dict(os.environ, GITHUB_EVENT_NAME='schedule', GITHUB_REF='refs/heads/main',
            GITHUB_REPOSITORY='outliner-online/outliner', GITHUB_SHA=self.sha, GITHUB_RUN_ID='123',
            GITHUB_RUN_ATTEMPT='2', GITHUB_WORKFLOW_REF='outliner-online/outliner/.github/workflows/e2e-runtime.yml@refs/heads/main',
            E2E_PROJECT='basic', E2E_BROWSER='chromium', E2E_RUNTIME_IMAGE='ghcr.io/outliner-online/outliner@sha256:' + 'a'*64)
        now = datetime.now(timezone.utc)
        self.context = dict(startedAt=(now - timedelta(seconds=3)).isoformat(), project='basic',
            executionId='123-2', runId='123', runAttempt='2', commit=self.sha)
        self.state = dict(status='passed', command_started=True, exit_code=0, child_exit_code=0,
            phase='completion', attempt=1, elapsed_seconds=1, updated_at=(now - timedelta(seconds=2)).isoformat(),
            shard='basic', execution_id='123-2', nonce='b'*32, startup_completed=True, prerequisite='ready', remaining_processes=[])
        self.runtime = dict(status='verified', image=self.env['E2E_RUNTIME_IMAGE'], sourceCommit=self.sha,
            buildRun='123', commit=self.sha, runId='123', runAttempt='2', browser='chromium')
        self.report = dict(errors=[], stats=dict(startTime=(now - timedelta(seconds=1)).isoformat(),
            skipped=0, unexpected=0, expected=1, flaky=0), suites=[dict(specs=[dict(tests=[dict(
            projectName='basic', status='expected', results=[dict(status='passed')])])])])
        self.write()

    def write(self):
        for name, value in [('execution-context.json', self.context), ('basic-startup-status.json', self.state),
                            ('prebuilt-runtime-chromium.json', self.runtime), ('tests.json', self.report),
                            ('basic-startup-completed.json', dict(status='completed', shard='basic',
                             execution_id='123-2', nonce='b'*32))]:
            (self.logs / name).write_text(json.dumps(value))

    def run_cli(self, expected):
        output = self.logs / 'receipt.json'
        output.write_text('{"old":"must-be-removed"}')
        result = subprocess.run(['python3', str(ROOT / 'scripts/ci/record-runtime-admission.py'),
            '--report', 'job_logs/tests.json', '--output', 'job_logs/receipt.json'],
            cwd=self.root, env=self.env, capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
        self.assertEqual(output.exists(), expected == 0)
        self.assertNotIn('must-be-removed', result.stdout + result.stderr)
        return json.loads(output.read_text()) if output.exists() else None

    def test_complete_native_receipt_binds_exact_current_checkout_and_both_identities(self):
        value = self.run_cli(0)
        self.assertEqual(value['consumer']['sourceCommit'], self.sha)
        self.assertEqual(value['producer']['runAttempt'], '2')
        self.assertEqual(value['tests']['cases'], 1)
        self.assertEqual(value['startup']['nonce'], 'b'*32)

    def test_missing_or_failed_readiness_never_credits_browser_only_candidate(self):
        (self.logs / 'basic-startup-status.json').unlink()
        self.run_cli(1)
        self.state.update(status='failed', exit_code=1, phase='readiness', prerequisite='pm2')
        self.write()
        self.run_cli(1)
        (self.logs / 'basic-startup-completed.json').unlink()
        self.run_cli(1)

    def test_wrong_browser_identity_old_attempt_and_wrong_checkout_are_refused(self):
        for field, value in [('image', 'different-digest'), ('runAttempt', '1'), ('sourceCommit', '0'*40)]:
            before = self.runtime.copy()
            self.runtime[field] = value
            self.write()
            self.run_cli(1)
            self.runtime = before
        self.write()
        self.env['GITHUB_SHA'] = '0'*40
        self.run_cli(1)

    def test_stale_or_wrong_project_or_skipped_test_report_cannot_create_receipt(self):
        before = self.report['stats']['startTime']
        self.report['stats']['startTime'] = self.context['startedAt']
        self.write()
        self.run_cli(1)
        self.report['stats']['startTime'] = before
        test = self.report['suites'][0]['specs'][0]['tests'][0]
        test['projectName'] = 'core-8'
        self.write()
        self.run_cli(1)
        test['projectName'] = 'basic'
        test['status'] = 'skipped'
        self.write()
        self.run_cli(1)
        self.write()
        os.utime(self.logs / 'tests.json', (1, 1))
        self.run_cli(1)


if __name__ == '__main__':
    unittest.main()
