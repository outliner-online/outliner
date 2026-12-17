"""Execute the actual normal workflow command with isolated real processes."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[2]


class StartupWorkflowTest(unittest.TestCase):
    def run_case(self, mode, project='core-8', expired=False, artifact_check=None,
                 outer_delay=0, replay=None, reject_evidence=False):
        with tempfile.TemporaryDirectory(prefix='all-shard-startup-') as directory:
            root = Path(directory)
            (root / 'job_logs').mkdir()
            (root / 'scripts/ci').mkdir(parents=True)
            started = datetime.now(timezone.utc) - timedelta(seconds=61 if expired else 0)
            (root / 'job_logs/execution-context.json').write_text(json.dumps({
                'startedAt': started.isoformat(), 'executionId': 'fixture-1', 'project': project,
            }))
            for name in ('run-bounded-e2e.py', 'verify-startup-evidence.py'):
                (root / 'scripts/ci' / name).symlink_to(ROOT / 'scripts/ci' / name)
            wrapper = (ROOT / 'scripts/ci/run-e2e-startup.sh').read_text()
            self.assertIn('--timeout-seconds=360 --job-budget-seconds=1320 --grace-seconds=10', wrapper)
            wrapper = wrapper.replace('--timeout-seconds=360', '--timeout-seconds=2')
            wrapper = wrapper.replace('--job-budget-seconds=1320', '--job-budget-seconds=60')
            wrapper = wrapper.replace('--grace-seconds=10', '--grace-seconds=0.15')
            if mode == 'gap_recover':
                # Delay retry setup after the first command has returned. The
                # gap must not be reported as time consumed by attempt one.
                wrapper = wrapper.replace('    attempt=$((attempt + 1))',
                                          '    sleep .3\n    attempt=$((attempt + 1))')
            (root / 'scripts/ci/run-e2e-startup.sh').write_text(wrapper)
            fixture = ROOT / 'scripts/tests/fixtures/bounded-startup'
            (root / 'scripts/ci-e2e-start.sh').symlink_to(fixture / 'start.sh')
            (root / 'scripts/control.py').symlink_to(fixture / 'control.py')
            if mode in ('late_completion', 'post_validation_delay', 'batched_recover'):
                # Hold the real completion-file validation across the original
                # deadline without changing the production supervisor command.
                (root / 'sitecustomize.py').write_text('''
import json
import pathlib
import sys
import time

original_read_text = pathlib.Path.read_text
progress_delayed = False
completion_validated = False
def delayed_completion_read(path, *args, **kwargs):
    global completion_validated, progress_delayed
    if (sys.argv[0].endswith('run-bounded-e2e.py')
            and str(path).endswith('-startup-completed.json')
            and __import__('os').environ['CONTROL_MODE'] == 'late_completion'):
        # Read the original native supervisor deadline from its live frame;
        # this test-local hook changes neither its clock nor its policy.
        frame = sys._getframe(1)
        while frame and not (frame.f_code.co_name == 'main'
                             and frame.f_code.co_filename.endswith('run-bounded-e2e.py')):
            frame = frame.f_back
        if frame is None:
            raise RuntimeError('Native supervisor frame is unavailable')
        deadline = frame.f_locals['deadline']
        began = time.monotonic()
        if not 0 < deadline - began <= 2:
            raise RuntimeError('Completion validation did not begin before its deadline')
        time.sleep(deadline - began + .05)
        finished = time.monotonic()
        pathlib.Path('validation-crossing.json').write_text(json.dumps({
            'started': began, 'deadline': deadline, 'finished': finished,
        }))
    if (sys.argv[0].endswith('run-bounded-e2e.py') and path.name == 'progress.json'
            and path.exists() and not progress_delayed
            and __import__('os').environ['CONTROL_MODE'] == 'batched_recover'):
        progress_delayed = True
        time.sleep(2.2)
    result = original_read_text(path, *args, **kwargs)
    if (sys.argv[0].endswith('run-bounded-e2e.py')
            and str(path).endswith('-startup-completed.json')
            and __import__('os').environ['CONTROL_MODE'] == 'post_validation_delay'):
        completion_validated = True
    if (sys.argv[0].endswith('run-bounded-e2e.py') and path.name == 'progress.json'
            and completion_validated and not progress_delayed
            and __import__('os').environ['CONTROL_MODE'] == 'post_validation_delay'):
        progress_delayed = True
        time.sleep(2.2)
    return result
pathlib.Path.read_text = delayed_completion_read
''')
            # Seed a previous execution's completion. Production must replace it.
            marker = root / f'job_logs/{project}-startup-completed.json'
            marker.write_text('{"status":"completed"}')
            os.utime(marker, (1, 1))
            workflow = (ROOT / '.github/workflows/ci-test-e2e.yml').read_text()
            block = workflow.split('      - name: Run E2E-specific startup (services + readiness)')[1]
            command = textwrap.dedent(block.split('        run: |\n')[1].split('        env:')[0])
            self.assertIn('bash scripts/ci/run-e2e-startup.sh', command)
            tests = workflow.split('      - name: Run E2E tests (${{ matrix.project }})')[1]
            self.assertLess(tests.index('verify-startup-evidence.py --require-success'), tests.index('cd client'))
            output = root / 'tests-output'
            output.touch()
            if replay is not None:
                # Replay at the supervisor output boundary, before the real entry
                # gate. Keep the live nonce, completion marker and service PIDs.
                updates, entry = replay
                command += f'''
python3 - <<'REPLAY'
import json
from pathlib import Path
status = Path('job_logs/{project}-startup-status.json')
record = json.loads(status.read_text())
record.update({updates!r})
for path in (status, Path('job_logs/setup-services-{project}.log')):
    path.write_text(json.dumps(record))
REPLAY
'''
                # Execute the hosted tests step, substituting only the browser
                # runner at the core-8 npm dispatch boundary.
                (root / 'client').mkdir()
                hosted = textwrap.dedent(tests.split('        run: |\n')[1].split('        env:')[0])
                command += f'''
fixture_root=$PWD
npm() {{
    [[ "$*" == "run github:test:e2e -- --project=$E2E_PROJECT" ]] || return 1
    cd "$fixture_root"
    {entry}
}}
'''
                command += hosted.replace('${{ matrix.project }}', project)
            else:
                command += '\npython3 scripts/ci/verify-startup-evidence.py --require-success\ntouch launched\n'
            sentinel = 'SYNTHETIC_SECRET_' + uuid.uuid4().hex
            env = {**os.environ, 'E2E_PROJECT': project, 'E2E_EXECUTION_ID': 'fixture-1',
                   'GITHUB_OUTPUT': str(output), 'E2E_BROWSER': 'chromium',
                   'CONTROL_MODE': mode, 'SECRET_SENTINEL': sentinel,
                   'WRITE_SERVICE_FILES': '1' if artifact_check else ''}
            if mode in ('late_completion', 'post_validation_delay', 'batched_recover'):
                env['PYTHONPATH'] = str(root) + os.pathsep + env.get('PYTHONPATH', '')
            unrelated = subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(60)'])
            wall_started = time.time()
            before = time.monotonic()
            try:
                result = subprocess.run(['bash', '-euo', 'pipefail', '-c', command], cwd=root,
                                        env=env, capture_output=True, text=True, timeout=10)
                # Model the hosted fixture being descheduled after the supervisor
                # has returned but before the outer timer is sampled.
                time.sleep(outer_delay)
                elapsed = time.monotonic() - before
                expected = 124 if expired or mode in ('pre', 'post', 'late', 'late_completion', 'post_validation_delay', 'batched_recover') else 7 if mode == 'failure' else 0
                record = json.loads((root / f'job_logs/{project}-startup-status.json').read_text())
                if replay is not None:
                    self.assertEqual(record['elapsed_seconds'], updates['elapsed_seconds'])
                    evidence = root / f'job_logs/{project}-startup-evidence.json'
                    self.assertEqual(json.loads(evidence.read_text())['status'],
                                     'missing_or_invalid' if reject_evidence else 'available')
                    self.assertEqual(output.read_text().splitlines(),
                                     [] if reject_evidence else ['startup_verified=true'])
                    if reject_evidence:
                        self.assertIs(record['startup_completed'], False)
                        self.assertEqual(json.loads((root / f'job_logs/setup-services-{project}.log').read_text()),
                                         record)
                        self.assertEqual(json.loads(marker.read_text()), dict(
                            status='completed', shard=project, execution_id='fixture-1', nonce=record['nonce']))
                self.assertEqual(result.returncode, 1 if reject_evidence else expected,
                                 result.stdout + result.stderr + json.dumps(record, indent=2))
                self.assertNotIn(sentinel, result.stdout + result.stderr)
                self.assertIsNone(unrelated.poll(), 'cleanup touched an unrelated process')
                self.assertEqual(record['exit_code'], expected)
                if mode == 'late_completion':
                    crossing = json.loads((root / 'validation-crossing.json').read_text())
                    self.assertLess(crossing['started'], crossing['deadline'])
                    self.assertGreater(crossing['finished'], crossing['deadline'])
                    self.assertFalse(record.get('startup_completed', False))
                    self.assertEqual(record['status'], 'timed_out')
                    self.assertIn('cleanup_finished_seconds', record)
                self.assertEqual(record['shard'], project)
                self.assertEqual(record['execution_id'], 'fixture-1')
                self.assertGreaterEqual(elapsed + .1, record['elapsed_seconds'])
                launched = root / 'launched'
                self.assertEqual(launched.exists(), expected == 0 and not reject_evidence, 'unexpected test entry state')
                self.assertEqual((root / 'ready').exists(), not expired and mode not in ('pre', 'failure'))
                self.assertEqual(marker.exists(), expected == 0)
                # The subprocess timeout is the outer harness fail-safe. Compare its
                # scheduling/finalization overhead with supervisor evidence instead
                # of treating all wall time as proof that the startup budget renewed.
                outside_supervisor = elapsed - record['elapsed_seconds']
                self.assertGreater(outside_supervisor, -.1)
                self.assertLess(outside_supervisor, 7.5,
                                f'outer harness stalled after supervisor: {record}')
                if not expired:
                    self.assertEqual(int((root / 'attempts').read_text()), 2 if mode in ('recover', 'gap_recover', 'batched_recover', 'late', 'late_completion', 'fast_recover', 'failure') else 1)
                else:
                    self.assertFalse((root / 'attempts').exists())
                if mode in ('pre', 'post', 'late') and not expired:
                    self.assertGreater(record['cleanup_started_seconds'], 1.9)
                    self.assertLess(record['cleanup_started_seconds'], 2.25)
                    self.assertLess(record['cleanup_finished_seconds'], 2.7)
                    self.assertLessEqual(record['budget_seconds'], 2)
                    self.assertEqual(record['phase'], 'pre_readiness' if mode == 'pre' else 'post_readiness')
                intervals = record.get('attempt_intervals', [])
                if not expired:
                    self.assertEqual([entry['attempt'] for entry in intervals],
                                     [1, 2] if mode in ('recover', 'gap_recover', 'batched_recover', 'late', 'late_completion', 'fast_recover', 'failure') else [1],
                                     'unexpected startup attempts')
                    self.assertTrue(all(entry['started_seconds'] <= entry['ended_seconds']
                                        for entry in intervals))
                if mode == 'recover':
                    first, second = intervals
                    self.assertEqual((root / 'failed-attempt').read_text(), '1')
                    self.assertEqual((root / 'ready').read_text(), '2')
                    self.assertEqual(first['last_phase'], 'pre_readiness')
                    self.assertEqual(second['last_phase'], 'completion')
                    self.assertEqual(record['attempt'], 2)
                    self.assertEqual(record['child_exit_code'], 0)
                    self.assertEqual(record['budget_seconds'], 2, 'changed startup budget')
                    self.assertLessEqual(first['ended_seconds'], second['started_seconds'])
                    self.assertLessEqual(second['ended_seconds'], record['elapsed_seconds'],
                                         'attempt exceeds supervisor time')
                    self.assertLess(record['elapsed_seconds'], record['budget_seconds'],
                                    'retry missed original deadline')
                    evidence = root / f'job_logs/{project}-startup-evidence.json'
                    if not reject_evidence:
                        self.assertGreaterEqual(launched.stat().st_mtime_ns, evidence.stat().st_mtime_ns,
                                                'test entry preceded verification')
                if mode == 'late':
                    first, second = intervals
                    self.assertLess(first['ended_seconds'], 1.2)
                    self.assertLess(second['ended_seconds'], 2.7)
                    self.assertLess(second['ended_seconds'] - second['started_seconds'], 1.6)
                    self.assertEqual(second['last_phase'], 'post_readiness')
                    self.assertAlmostEqual(second['ended_seconds'],
                                           record['cleanup_started_seconds'], delta=.1)
                    self.assertGreater(record['cleanup_finished_seconds'],
                                       second['ended_seconds'] + .1)
                if mode == 'gap_recover':
                    first, second = intervals
                    self.assertGreater(second['started_seconds'] - first['ended_seconds'], .2)
                    self.assertLess(first['ended_seconds'] - first['started_seconds'], .4)
                if mode == 'batched_recover':
                    first, second = intervals
                    self.assertLessEqual(record['budget_seconds'], 2)
                    self.assertGreaterEqual(record['cleanup_started_seconds'], 2)
                    self.assertLess(record['cleanup_started_seconds'], 3.5)
                    self.assertLess(record['cleanup_finished_seconds'], 3.8)
                    self.assertGreater(first['ended_seconds'] - first['started_seconds'], .5)
                    self.assertLessEqual(first['ended_seconds'], second['started_seconds'])
                    self.assertLess(first['ended_seconds'] - first['started_seconds'], 1.2)
                    self.assertGreater(second['ended_seconds'] - second['started_seconds'], .1)
                if expected:
                    self.assertEqual(record.get('remaining_processes', []), [])
                # Run the shipped always() evidence check even after failure.
                check = subprocess.run([sys.executable, 'scripts/ci/verify-startup-evidence.py'],
                                       cwd=root, env=env, capture_output=True, text=True)
                self.assertEqual(check.returncode, 1 if reject_evidence else 0, check.stdout + check.stderr)
                for path in (root / 'job_logs').iterdir():
                    self.assertNotIn(sentinel, path.read_text())
                    if path.name != 'execution-context.json':
                        self.assertGreaterEqual(path.stat().st_mtime, wall_started)
                self.assertIn('elapsed_seconds', record)
                self.assertIn('attempt', record)
                pids = [int(pid) for pid in (root / 'owned.pids').read_text().split()] if not expired else []
                for pid in pids:
                    if expected:
                        with self.assertRaises(ProcessLookupError):
                            os.kill(pid, 0)
                    else:
                        self.assertIn(pid, [row['pid'] for row in record['retained_service_processes']])
                        os.kill(pid, 0)
                if artifact_check:
                    artifact_check(root, env, sentinel, expected)
            finally:
                unrelated.terminate()
                unrelated.wait()
                if (root / 'owned.pids').exists():
                    for pid in (root / 'owned.pids').read_text().split():
                        try:
                            os.kill(int(pid), signal.SIGKILL)
                        except ProcessLookupError:
                            pass

    def test_normal_pre_readiness_stall(self):
        self.run_case('pre')

    def test_normal_post_readiness_stall(self):
        self.run_case('post')

    def test_retry_completes_inside_original_deadline(self):
        self.run_case('recover')

    def test_retry_evidence_at_rounded_boundary(self):
        first = dict(attempt=1, started_seconds=.01, ended_seconds=.46, last_phase='pre_readiness')
        second = dict(attempt=2, started_seconds=.47, ended_seconds=.65, last_phase='completion')
        valid = dict(elapsed_seconds=.7, attempt_intervals=[first, second])
        self.run_case('recover', replay=(dict(valid, elapsed_seconds=.69), 'touch launched'))
        # Outer scheduling alone can take the harness past the two-second budget.
        self.run_case('recover', outer_delay=2, replay=(valid, 'touch launched'))

        self.run_case('recover', replay=(dict(valid, startup_completed=False), 'touch launched'),
                      reject_evidence=True)

        single = dict(second, attempt=1)
        for changes, entry, reason in (
            (dict(attempt=1, attempt_intervals=[single]), 'touch launched', 'unexpected startup attempts'),
            (dict(elapsed_seconds=.6), 'touch launched', 'attempt exceeds supervisor time'),
            (dict(budget_seconds=4), 'touch launched', 'changed startup budget'),
            (dict(elapsed_seconds=2.1, attempt_intervals=[first, dict(second, ended_seconds=2.05)]),
             'touch launched', 'retry missed original deadline'),
            ({}, 'true', 'unexpected test entry state'),
            ({}, 'touch -d @1 launched', 'test entry preceded verification'),
        ):
            with self.subTest(reason=reason), self.assertRaisesRegex(AssertionError, reason):
                self.run_case('recover', outer_delay=2 if changes.get('elapsed_seconds', 0) >= 2 else 0,
                              replay=(valid | changes, entry))

    def test_retry_scheduling_gap_is_not_charged_to_failed_attempt(self):
        self.run_case('gap_recover')

    def test_immediate_failure_still_retains_both_attempts(self):
        self.run_case('fast_recover')

    def test_batched_transitions_retain_attempt_timing(self):
        self.run_case('batched_recover')

    def test_retry_does_not_renew_deadline(self):
        self.run_case('late')

    def test_completion_validation_crossing_deadline_cannot_launch(self):
        self.run_case('late_completion')

    def test_post_validation_evidence_delay_cannot_launch(self):
        self.run_case('post_validation_delay')

    def test_outer_delay_is_not_reported_as_startup_overrun(self):
        self.run_case('late', outer_delay=.8)

    def test_exhausted_job_relative_budget_does_not_launch(self):
        self.run_case('success', expired=True)

    def test_utils_regression_success_failure_and_stall(self):
        for mode in ('success', 'failure', 'pre'):
            self.run_case(mode, 'utils')


if __name__ == '__main__':
    unittest.main()
