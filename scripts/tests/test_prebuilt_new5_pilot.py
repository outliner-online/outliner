"""Deterministic offline contracts; no installs, services, Docker or network."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]


def read_yaml(path):
    return yaml.safe_load((ROOT / path).read_text())


class PilotContract(unittest.TestCase):
    def test_guard_accepts_only_exact_repository_dispatch_branch_and_safe_namespace(self):
        valid = dict(GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_REPOSITORY='outliner-online/outliner',
                     GITHUB_REF='refs/heads/dot/outliner-ci-prebuilt-new5-pilot', PILOT_CACHE_BUST='pair-01')
        cases = [(valid, 0)]
        for key, values in {
            'GITHUB_EVENT_NAME': ['pull_request', 'workflow_call', 'push', ''],
            'GITHUB_REPOSITORY': ['fork/outliner', ''],
            'GITHUB_REF': ['refs/heads/main', 'refs/tags/dot/outliner-ci-prebuilt-new5-pilot',
                           'refs/heads/dot/outliner-ci-prebuilt-new5-pilot-extra', ''],
            'PILOT_CACHE_BUST': ['', 'x' * 49, '../shared', 'a b', 'x\nother=value', '$(false)'],
        }.items():
            cases.extend((dict(valid, **{key: value}), 1) for value in values)
        for env, expected in cases:
            with self.subTest(env=env):
                result = subprocess.run(['bash', str(ROOT / 'scripts/ci/guard-prebuilt-new5.sh')],
                                        env=env, capture_output=True, timeout=2)
                self.assertEqual(result.returncode, expected)

    def test_workflow_isolation_and_permissions(self):
        workflow = read_yaml('.github/workflows/ci-test-e2e.yml')
        events = workflow.get('on', workflow.get(True))
        self.assertEqual(set(events), {'workflow_call', 'workflow_dispatch'})
        self.assertIsNone(events['workflow_call'])
        self.assertIs(events['workflow_dispatch']['inputs']['prebuilt_new5_pilot']['default'], False)
        jobs = workflow['jobs']
        for name in ['selection-coverage', 'e2e-test', 'new-2-complete', 'new-3-complete', 'new-4-complete']:
            self.assertIn("needs.prebuilt-new5-guard.result", jobs[name]['if'])
            self.assertIn("github.ref == 'refs/heads/dot/outliner-ci-prebuilt-new5-pilot'", jobs[name]['if'])
        self.assertEqual(jobs['prebuilt-new5-guard']['if'],
                         "github.event_name == 'workflow_dispatch' && inputs.prebuilt_new5_pilot == true")
        for name in ['baseline', 'candidate']:
            job = jobs['prebuilt-new5-' + name]
            self.assertEqual(job['needs'], 'prebuilt-new5-guard')
            self.assertNotIn('strategy', job)
            self.assertNotIn('environment', job)
            self.assertEqual(job['permissions'], {'contents': 'read', **({'packages': 'read'} if name == 'candidate' else {})})
            self.assertEqual(job['steps'][-1]['uses'], './.github/actions/prebuilt-new5-pilot')
        self.assertTrue(jobs['prebuilt-new5-candidate']['container']['image'].endswith(
            'sha256:ded22441e0038e22ddae4f9d72df65b6ee6f97c15397c4fe01008f7981cd9edc'))

    def test_existing_setup_defaults_and_exact_cache_policy(self):
        setup = read_yaml('.github/actions/setup-e2e-deps/action.yml')
        self.assertEqual(setup['inputs']['prebuilt-pilot']['default'], 'false')
        self.assertEqual(setup['inputs']['pilot-cache-scope']['default'], '')
        steps = {s['name']: s for s in setup['runs']['steps']}
        self.assertEqual(steps['Install npm dependencies']['if'], "steps.cache-node-modules.outputs.cache-hit != 'true'")
        self.assertEqual(steps['Install npm dependencies']['run'].count('npm ci'), 4)
        for name in ['Use JDK 21', 'Cache Playwright browser', 'Install OS packages and Playwright browser']:
            self.assertEqual(steps[name]['if'], "inputs.prebuilt-pilot != 'true'")
        for name in ['Cache npm dependency trees', 'Cache Firebase CLI', 'Cache Playwright browser']:
            self.assertIn('${{ steps.pilot-runtime.outputs.suffix }}', steps[name]['with']['key'])
        action = (ROOT / '.github/actions/prebuilt-new5-pilot/action.yml').read_text()
        workflow = (ROOT / '.github/workflows/ci-test-e2e.yml').read_text()
        self.assertIn('scripts/ci/run-new5-selected.sh', action)
        self.assertNotIn('scripts/ci/run-new5-selected.sh', workflow)
        self.assertEqual((ROOT / 'scripts/ci/run-new5-selected.sh').read_text().count('npm run github:test:e2e -- --project=new-5'), 1)

    def test_missing_results_cannot_be_success_or_leak_environment(self):
        spec = importlib.util.spec_from_file_location('evidence', ROOT / 'scripts/ci/prebuilt-new5-evidence.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as directory:
            previous = Path.cwd()
            try:
                os.chdir(directory)
                for file in ['package-lock.json', 'client/package-lock.json', 'server/package-lock.json', 'functions/package-lock.json']:
                    Path(file).parent.mkdir(exist_ok=True)
                    Path(file).write_text('{}')
                # Environment control is test-only; production only reads its allowlist.
                old_env = os.environ.copy()
                os.environ.update( {'GITHUB_SHA': 'a' * 40, 'GITHUB_RUN_ID': '1',
                                            'GITHUB_RUN_ATTEMPT': '1', 'PILOT_TEST_OUTCOME': 'success',
                                            'SECRET_CANARY': 'never-retain-this'})
                try:
                    module.update('init', ['candidate', 'test-01'])
                    module.update('test-start', [])
                    self.assertFalse(module.update('finish', []))
                    output = Path('job_logs/pilot-measurement.json').read_text()
                    self.assertEqual(json.loads(output)['status'], 'unsuccessful-measurement')
                    self.assertNotIn('never-retain-this', output)
                    report = {'specs': [dict(file='new/example.spec.ts', line=1, column=1, title='example',
                              tests=[dict(projectName='new-5', results=[
                                  {'startTime': '2026-12-10T00:00:00Z'},
                                  {'startTime': '2026-12-10T00:01:00Z'}])])]}
                    Path('job_logs/pilot-results.json').write_text(json.dumps(report))
                    Path('job_logs/new-5-command-status.json').write_text(json.dumps(dict(
                        status='passed', exit_code=0, command_started=True, updated_at='2026-12-10T00:02:00Z',
                        error='never-retain-this')))
                    Path('job_logs/pilot-runtime.json').write_text(json.dumps(dict(
                        status='passed', node='v22.1.0', java='21.0.1', playwrightVersion='1.65.1',
                        browserVersion='locked', chromiumRevision='1234')))
                    self.assertTrue(module.update('finish', []))
                    output = Path('job_logs/pilot-measurement.json').read_text()
                    self.assertEqual(json.loads(output)['counts'], dict(collected=1, attempts=2, retries=1))
                    self.assertNotIn('never-retain-this', output)
                finally:
                    os.environ.clear()
                    os.environ.update(old_env)
            finally:
                os.chdir(previous)


if __name__ == '__main__':
    unittest.main()
