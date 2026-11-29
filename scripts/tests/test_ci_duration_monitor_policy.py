"""GitHub-native admission before unchanged issue reconciliation; never live writes."""

import copy
from datetime import timedelta
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import yaml
import test_ci_duration_monitor as fixtures
from test_ci_duration_monitor import GitHub, NOW, REPOSITORY, Result, job, stamp
from scripts import ci_duration_monitor as monitor

ROOT = Path(__file__).resolve().parents[2]


class PolicyTests(unittest.TestCase):
    setUp = fixtures.MonitorTests.setUp
    run_cli = fixtures.MonitorTests.run_cli
    report = fixtures.MonitorTests.report

    def repository_sources(self):
        workflows = monitor.read_config(ROOT / '.github/ci-duration-monitor.json')
        self.github.sources = {str(p.relative_to(ROOT)): p.read_text() for p in (ROOT / '.github').rglob('*.yml')}
        for workflow in workflows:
            for family in workflow.families:
                for source in family.source_paths:
                    self.github.sources[source] = (ROOT / source).read_text()
        return workflows

    def test_single_completed_separated_execution_is_a_candidate(self):
        self.assertEqual(self.run_cli(recurring=False), 0)
        self.assertEqual(len(self.github.issues), 1)
        self.assertEqual(self.report()['admission'][0]['classification'], 'qualifies-new')

    def test_historical_owner_intervals_are_not_relabelled_as_current_shards(self):
        workflows = self.repository_sources()
        workflow = next(w for w in workflows if w.path.endswith('/ci.yml'))
        records = json.loads((ROOT / 'scripts/tests/fixtures/ci-duration/owner-test-steps.json').read_text())
        self.github.runs, self.github.jobs = [], {}
        # These historical API intervals stay bound to their original execution
        # contracts. The old unit aggregate, server wrapper, and new-4 aggregate
        # are diagnostic rather than being relabelled as current native shards.
        for row in records:
            run = copy.deepcopy(row['run'])
            run.update(repository={'full_name':REPOSITORY}, head_repository={'full_name':REPOSITORY})
            if run['id'] not in [r['id'] for r in self.github.runs]: self.github.runs.append(run)
            self.github.jobs.setdefault((run['id'], row['job']['run_attempt']), []).append(row['job'])
            # The real latest view can report attempt 2. Older attempts are empty
            # in this boundary fixture; no duplicate execution is manufactured.
            for attempt in range(1, row['job']['run_attempt']): self.github.jobs.setdefault((run['id'], attempt), [])
        now = NOW + timedelta(hours=10)
        with patch.object(monitor, 'logger'):
            report = monitor.run_monitor(self.github, (workflow,), REPOSITORY, 'ignored', now=now, lookback_hours=48, publish=False)
        admitted = {a['family']: a for a in report['admission'] if a['qualifying_job_ids']}
        # The fixture predates the sharded server entrypoint. Its old server and
        # aggregate E2E evidence must not be certified against the new workflow.
        self.assertEqual(set(admitted), set())
        self.assertEqual(report['admission_summary']['qualifying_candidates'],0)
        self.assertEqual(report['admission_summary']['qualifying_families_new'],0)
        measured = {s['job_id']:s['qualifying_test_step_seconds'] for o in report['observations'] for s in o['samples'] if s['diagnostic_reason'] is None}
        self.assertEqual(measured, {})
        self.assertEqual(self.github.mutations,[])
        self.assertFalse(any('/logs' in path or '/artifacts' in path for _,path,_ in self.github.calls))

    def test_native_unit_shards_cover_both_entries_and_dry_run_existing_reconciliation(self):
        workflows = self.repository_sources()

        def step(name, start, end):
            return {'name':name, 'status':'completed', 'conclusion':'success',
                    'started_at':stamp(start), 'completed_at':stamp(end)}

        for workflow_path, prefix in [
            ('.github/workflows/ci.yml', 'unit-test / '),
            ('.github/workflows/ci-test-unit.yml', ''),
        ]:
            with self.subTest(workflow=workflow_path):
                workflow = next(w for w in workflows if w.path == workflow_path)
                run = copy.deepcopy(GitHub().runs[0])
                run.update(path=workflow_path, head_sha='b' * 40,
                           repository={'full_name':REPOSITORY}, head_repository={'full_name':REPOSITORY})
                qualifying = job(101, 1350, name=f'{prefix}unit shard 1 of 2')
                qualifying['steps'] = [step('Setup Test Environment', -1350, -700),
                                       step('Run unit test shard', -700, 0)]
                below = job(102, 1249, name=f'{prefix}unit shard 2 of 2')
                below['steps'] = [step('Setup Test Environment', -1249, -599),
                                  step('Run unit test shard', -599, 0)]
                baseline = job(103, 900, name=f'{prefix}native coverage schema baseline')
                baseline['steps'] = [step('Generate native unit coverage schema', -900, 0)]
                aggregate = job(104, 900, name=f'{prefix}unit-test')
                aggregate['steps'] = [step('Verify complete selection, merge coverage, and run base tests', -900, 0)]
                self.github.runs = [run]
                self.github.jobs = {(10, 1): [qualifying, below, baseline, aggregate]}
                self.github.issues, self.github.comments, self.github.calls = [], {}, []

                source = monitor.CurrentSource(self.github, monitor._call, REPOSITORY)
                observations, _ = monitor.collect(self.github, (workflow,), NOW - timedelta(hours=1), source)
                unit = next(o for o in observations if o.family.key == 'unit-tests')
                samples = {sample.job_id: sample for sample in unit.samples}
                self.assertEqual(samples[101].qualifying_test_step_seconds, 700)
                self.assertEqual(samples[102].diagnostic_reason, 'separated test execution is below 600 seconds')
                self.assertNotIn(103, samples)
                self.assertNotIn(104, samples)

                key = monitor._key(REPOSITORY, unit)
                body = key + '\n\nOwner-reviewed Objective and Requirements stay exactly as queued.\n' + samples[101].marker
                self.github.issues = [{'number':6058, 'state':'open', 'closed_at':None, 'body':body,
                                       'labels':[{'name':monitor.MANAGED_LABEL},{'name':monitor.READY_LABEL}]}]
                self.github.comments = {6058:[{'body':key}]}
                self.github.calls.clear()
                with tempfile.TemporaryDirectory() as directory, \
                     patch.dict('os.environ', {'GITHUB_TOKEN':'test-only-token'}), \
                     patch.object(monitor, 'logger'):
                    result = monitor.main([
                        '--repository', REPOSITORY,
                        '--config', str(ROOT / '.github/ci-duration-monitor.json'),
                        '--output-dir', directory,
                        '--source-ref', 'b' * 40,
                        '--lookback-hours', '1',
                    ], client_factory=lambda _token, _repository:self.github, now=NOW)
                    report = json.loads((Path(directory) / 'report.json').read_text())
                self.assertEqual(result, 0)
                admission = next(item for item in report['admission'] if item['family'] == 'unit-tests')
                self.assertEqual(admission['classification'], 'qualifies-existing')
                self.assertEqual(report['actions'][0]['action'], 'unchanged')
                self.assertEqual(self.github.mutations, [])

    def test_old_mixed_server_boundary_is_not_retroactively_certified(self):
        workflows=self.repository_sources();workflow=next(w for w in workflows if w.path.endswith('/ci.yml'))
        row=next(r for r in json.loads((ROOT/'scripts/tests/fixtures/ci-duration/owner-test-steps.json').read_text()) if r['family']=='server-tests')
        run=copy.deepcopy(row['run']);run.update(repository={'full_name':REPOSITORY},head_repository={'full_name':REPOSITORY})
        self.github.runs=[run];self.github.jobs={(run['id'],1):[row['job']]}
        original=self.github.request
        def historical(method,path,payload=None):
            if path.startswith('contents/scripts/run-server-test-command.sh') and 'ref='+run['head_sha'] in path:return Result(404,{})
            return original(method,path,payload)
        with patch.object(self.github,'request',side_effect=historical), patch.object(monitor,'logger'):
            report=monitor.run_monitor(self.github,(workflow,),REPOSITORY,'ignored',now=NOW+timedelta(hours=10),lookback_hours=48,publish=False)
        self.assertEqual(report['admission_summary']['qualifying_candidates'],0)
        self.assertEqual(report['observations'][2]['samples'][0]['diagnostic_reason'],'configured test step is absent from the current job entrypoint')
        self.assertEqual(self.github.mutations,[])

    def test_all_five_owner_closed_false_shapes_remain_nonpublished(self):
        workflows=self.repository_sources()
        records=json.loads((ROOT/'scripts/tests/fixtures/ci-duration/owner-closed.json').read_text())
        durations={5998:708,5999:698,6000:603,6001:640,6003:657}
        for row in records:
            with self.subTest(issue=row['issue']):
                path='.github/workflows/ci.yml' if row['issue']==5998 else '.github/workflows/ci-onprem.yml' if row['issue']==5999 else '.github/workflows/ci-schedule-hosting-page.yml' if row['issue']==6000 else '.github/workflows/ci-schedule-hosting-service.yml' if row['issue']==6001 else '.github/workflows/ci-test-container-build.yml'
                workflow=next(w for w in workflows if w.path==path)
                candidate=job(row['job_id'],durations[row['issue']],name=row['name'],conclusion=row['conclusion'])
                candidate['steps']=copy.deepcopy(row['steps'])
                for step in candidate['steps']:
                    seconds=monitor._seconds(step.get('started_at'),step.get('completed_at'))
                    if seconds is not None: step.update(started_at=stamp(-seconds),completed_at=stamp())
                self.github.runs=[{**GitHub().runs[0],'path':path}]
                self.github.jobs={(10,1):[candidate]}
                self.github.issues,self.github.comments,self.github.calls=[],{},[]
                source=monitor.CurrentSource(self.github,monitor._call,REPOSITORY)
                observations,_=monitor.collect(self.github,(workflow,),NOW-timedelta(days=2),source)
                observation=next(o for o in observations if o.samples)
                self.github.issues=[{'number':row['issue'],'state':'closed','closed_at':stamp(-1),'body':monitor._key(REPOSITORY,observation),'labels':[{'name':monitor.MANAGED_LABEL}]}]
                for _ in range(2):
                    with patch.object(monitor,'logger'):
                        report=monitor.run_monitor(self.github,(workflow,),REPOSITORY,'ignored',now=NOW,lookback_hours=48,publish=True)
                    self.assertEqual(report['actions'],[])
                    self.assertTrue(all(s['diagnostic_reason'] for o in report['observations'] for s in o['samples']))
                self.assertEqual(self.github.mutations,[])
                self.assertEqual(self.github.issues[0]['state'],'closed')

    def test_current_main_manual_and_verified_pr_routes(self):
        for event in ['push','workflow_dispatch','pull_request']:
            with self.subTest(event=event):
                self.github=GitHub()
                run=self.github.runs[0];run['event']=event
                if event=='pull_request':
                    run['head_branch']='current-feature'
                    run['pull_requests']=[{'base':{'ref':'main','repo':{'id':987528414}},'head':{'ref':'current-feature','repo':{'id':987528414}}}]
                self.assertEqual(self.run_cli(recurring=False),0)
                self.assertEqual(len(self.github.issues),1)

    def test_current_browser_variants_use_steps_not_reporter_format(self):
        workflows=self.repository_sources();workflow=next(w for w in workflows if w.path.endswith('/ci.yml'))
        for variant in ['new-4-1','new-4-2','new-4','new-3a','new-3b','firefox-selection-new','onprem']:
            self.github.runs=[{**GitHub().runs[0],'path':workflow.path}]
            candidate=job(seconds=900,name='e2e-test / e2e-test ('+variant+')')
            candidate['steps'][0]['name']='Run E2E tests ('+variant+')'
            self.github.jobs={(10,1):[candidate]};self.github.issues=[]
            with patch.object(monitor,'logger'):
                result=monitor.run_monitor(self.github,(workflow,),REPOSITORY,'ignored',now=NOW,lookback_hours=48,publish=False)
            admitted=[a for a in result['admission'] if a['qualifying_job_ids']]
            # new-4's aggregate entrypoint changed with the current orchestration;
            # the unchanged native variants remain independently admissible.
            self.assertEqual(len(admitted),0 if variant in {'new-4','onprem'} else 1)
            if variant == 'new-4':
                sample = next(s for o in result['observations'] for s in o['samples'])
                self.assertEqual(sample['diagnostic_reason'], 'configured test step is absent from the current job entrypoint')

    def test_unknown_branch_fork_base_variant_and_source_are_diagnostic(self):
        for mode in ['branch','unverified-pr','foreign-base','retired','source','inactive','wrong-step','step-failed','step-short','setup-dominates']:
            with self.subTest(mode=mode):
                self.github=GitHub();candidate=job(seconds=900);self.github.jobs[(10,1)]=[candidate]
                run=self.github.runs[0]
                if mode=='branch':run['head_branch']='prototype'
                if mode=='unverified-pr':run['event']='pull_request'
                if mode=='foreign-base':run.update(event='pull_request',pull_requests=[{'base':{'ref':'main','repo':{'id':99}},'head':{'ref':'main','repo':{'id':987528414}}}])
                if mode=='retired':candidate['name']='Tests (retired)'
                if mode=='wrong-step':candidate['steps'][0]['name']='Run tests from retired variant'
                if mode=='step-failed':candidate['steps'][0]['conclusion']='failure'
                if mode=='step-short':candidate['steps'][0]['started_at']=stamp(-599)
                if mode=='setup-dominates':candidate.update(started_at=stamp(-1300));candidate['steps'][0]['started_at']=stamp(-610)
                original=self.github.request
                def request(method,path,payload=None):
                    if mode=='source' and path.startswith('contents/') and 'ref='+'a'*40 in path:return Result(404,{})
                    if mode=='inactive' and path.startswith('actions/workflows/') and '/runs?' not in path:return Result(200,{'state':'disabled_manually','path':'.github/workflows/ci.yml'})
                    return original(method,path,payload)
                with patch.object(self.github,'request',side_effect=request):self.assertEqual(self.run_cli(recurring=False),0)
                self.assertEqual(self.github.mutations,[])

    def test_sys_auth_source_and_pagination_fail_before_writes(self):
        for target in ['','branches/main','contents/','/jobs?']:
            self.github=GitHub();original=self.github.request
            def request(method,path,payload=None):
                if (path==target if target in ['', 'branches/main'] else target in path):return Result(403,{})
                return original(method,path,payload)
            with patch.object(self.github,'request',side_effect=request):self.assertEqual(self.run_cli(),1)
            self.assertEqual(self.github.mutations,[])


class ServerBoundaryTest(unittest.TestCase):
    def test_exact_preparation_and_execution_contract(self):
        workflow=yaml.safe_load((ROOT/'.github/workflows/ci-test-server.yml').read_text())
        steps=workflow['jobs']['server-test-shard']['steps'];prep=next(s for s in steps if s.get('name')=='Prepare server test runtime');execution=next(s for s in steps if s.get('name')=='Run server tests')
        self.assertEqual(prep['run'].splitlines()[0],'SKIP_SERVER_START=1 SKIP_PORT_WAIT=1 bash scripts/setup.sh')
        self.assertIn('test -x server/node_modules/.bin/mocha',prep['run'])
        self.assertIn('test -f server/node_modules/ts-node/esm.mjs',prep['run'])
        self.assertEqual(prep['env'],execution['env'])
        self.assertLess(steps.index(prep),steps.index(execution))
        package=json.loads((ROOT/'server/package.json').read_text())
        self.assertEqual(package['scripts']['test'],'bash ../scripts/run-server-tests.sh')
        self.assertEqual(package['scripts']['test:prepared'],'bash ../scripts/run-server-test-command.sh')
        self.assertNotIn('pretest',package['scripts'])
        self.assertNotIn('posttest',package['scripts'])
        self.assertIn('scripts/ci/run-server-test-shard.sh',execution['run'])
        old=(ROOT/'scripts/tests/fixtures/ci-duration/server-command-baseline.sh').read_text()
        actual=(ROOT/'scripts/run-server-test-command.sh').read_text()
        self.assertIn('"tests/**/*.test.{js,cjs,ts}"',actual)
        for exclusion in old.split('--exclude ')[1:]:
            self.assertIn('--exclude '+exclusion.split(' --')[0].strip(),actual)
        self.assertNotIn('bash scripts/setup.sh',actual)
        self.assertIn('Server test runtime is not prepared',actual)
        self.assertIn('SKIP_SERVER_START=1 SKIP_PORT_WAIT=1 bash "$ROOT_DIR/scripts/setup.sh"',(ROOT/'scripts/run-server-tests.sh').read_text())



if __name__=='__main__':unittest.main()
