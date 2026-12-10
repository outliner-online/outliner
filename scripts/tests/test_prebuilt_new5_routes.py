"""Normal run scripts and verify/report routes must remain exactly as committed."""
from pathlib import Path
import shlex
import subprocess
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
SOURCE = '39ad4b20d46ed9d5bb3b01d646a296fda7500a70'
WORKFLOW = '.github/workflows/ci-test-e2e.yml'
NORMAL = ['selection-coverage', 'e2e-test', 'new-2-complete', 'new-3-complete', 'new-4-complete']


def condition(expression, values):
    expression = expression.removeprefix('${{').removesuffix('}}').strip()
    expression = expression.replace('always()', 'True').replace('!cancelled()', 'True').replace('&&', ' and ').replace('||', ' or ')
    expression = expression.replace('!(', 'not (')
    for name, value in values.items():
        expression = expression.replace(name, repr(value))
    return eval(expression, {'__builtins__': {}}, {})


class NormalRoutes(unittest.TestCase):
    def test_all_existing_job_steps_and_verify_routes_are_byte_identical(self):
        original = yaml.safe_load(subprocess.check_output(
            ['git', 'show', f'{SOURCE}:{WORKFLOW}'], cwd=ROOT, text=True))
        current = yaml.safe_load((ROOT / WORKFLOW).read_text())
        for name in NORMAL:
            with self.subTest(job=name):
                # Includes complete run strings, log names, reporting, uploads and verification commands.
                for key, value in original['jobs'][name].items():
                    if key not in ('if', 'needs'):
                        self.assertEqual(current['jobs'][name][key], value)
        original_run = next(step['run'] for step in original['jobs']['e2e-test']['steps'] if step.get('id') == 'tests')
        invocation = next(line.strip() for line in original_run.splitlines()
                          if 'npm run github:test:e2e -- --project="$project" 2>&1 | tee -a' in line)
        self.assertEqual(invocation, 'npm run github:test:e2e -- --project="$project" 2>&1 | tee -a "../job_logs/e2e-${E2E_BROWSER}-${project}-${E2E_EXECUTION_ID}.log"')
        helper = (ROOT / 'scripts/ci/run-new5-selected.sh').read_text()
        pilot_command = next(line for line in helper.splitlines() if line.startswith('npm '))
        self.assertEqual(shlex.split(pilot_command),
                         shlex.split(invocation.split(' 2>&1 | tee -a ')[0].replace('$project', 'new-5')))

    def test_normal_and_pilot_routing_for_calls_manual_and_invalid_dispatches(self):
        jobs = yaml.safe_load((ROOT / WORKFLOW).read_text())['jobs']
        branch = 'refs/heads/dot/outliner-ci-prebuilt-new5-pilot'
        for event, ref, enabled, guard_result, normal in [
            ('workflow_call', branch, False, 'skipped', True),
            ('workflow_call', 'refs/heads/main', True, 'skipped', True),
            ('workflow_dispatch', 'refs/heads/main', False, 'skipped', True),
            ('workflow_dispatch', branch, False, 'skipped', True),
            ('workflow_dispatch', branch, True, 'success', False),
            ('workflow_dispatch', 'refs/heads/main', True, 'failure', False),
            ('workflow_dispatch', branch, True, 'failure', False),  # Invalid cache_bust.
        ]:
            values = {'github.event_name': event, 'github.repository': 'outliner-online/outliner',
                      'github.ref': ref, 'inputs.prebuilt_new5_pilot': enabled,
                      'needs.prebuilt-new5-guard.result': guard_result, 'true': True}
            for name in NORMAL:
                with self.subTest(event=event, ref=ref, enabled=enabled, job=name):
                    self.assertEqual(condition(jobs[name]['if'], values), normal)
                    self.assertIn('prebuilt-new5-guard', jobs[name]['needs'])
            self.assertEqual(condition(jobs['prebuilt-new5-guard']['if'], values),
                             event == 'workflow_dispatch' and enabled)
            for name in ('prebuilt-new5-baseline', 'prebuilt-new5-candidate'):
                self.assertEqual(jobs[name]['needs'], 'prebuilt-new5-guard')
                self.assertNotIn('if', jobs[name])  # Default success() skips failed/skipped guard.


if __name__ == '__main__':
    unittest.main()
