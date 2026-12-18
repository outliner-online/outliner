"""Real own-process cleanup + synthetic APT command adapters. No real APT/network."""
import fcntl
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'scripts/ci'))
spec=importlib.util.spec_from_file_location('download',ROOT/'scripts/ci/ubuntu_mirror_download.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class Pipeline(unittest.TestCase):
    def exercise(self,statuses,drift=False):
        calls=[];statuses=dict(statuses)
        def run(stage,argv,cap,**kwargs):calls.append((stage,argv,cap,kwargs));return statuses.get(stage,0)
        def resolve(opts,pkgs):return ['changed'] if drift and 'retry' in opts else ['same']
        result=m.pipeline(run,resolve,['normal'],['a','b'],lambda:500,lambda code:['retry'])
        return result,calls
    def test_normal_first_success_install_once_no_download(self):
        code,calls=self.exercise({});self.assertEqual(code,0)
        self.assertEqual([x[0] for x in calls],['update','download-first','install-no-download'])
        self.assertIn('--download-only',calls[1][1]);self.assertIn('--no-download',calls[-1][1])
        self.assertEqual(calls[1][2],150);self.assertEqual(calls[-1][2],500)
        self.assertEqual(calls[-1][3],{'allow_dpkg_mutation':True})
    def test_slow_first_then_one_retry(self):
        code,calls=self.exercise({'download-first':124});self.assertEqual(code,0)
        self.assertEqual([x[0] for x in calls],['update','download-first','retry-update','download-retry','install-no-download'])
        self.assertLessEqual(calls[3][2],270)
    def test_both_fail_no_install(self):
        code,calls=self.exercise({'download-first':124,'download-retry':100});self.assertEqual(code,100)
        self.assertNotIn('install-no-download',[x[0] for x in calls])
    def test_dpkg_failure_not_retried(self):
        code,calls=self.exercise({'install-no-download':42});self.assertEqual(code,42)
        self.assertEqual(sum(x[0]=='install-no-download' for x in calls),1)
        self.assertNotIn('download-retry',[x[0] for x in calls])
    def test_update_failure_never_switches_pool(self):
        code,calls=self.exercise({'update':100});self.assertEqual(code,100);self.assertEqual(len(calls),1)
    def test_resolution_drift_blocks_dpkg(self):
        code,calls=self.exercise({'download-first':124},True);self.assertEqual(code,64)
        self.assertNotIn('install-no-download',[x[0] for x in calls])
    def test_uncertain_cleanup_never_retries(self):
        code,calls=self.exercise({'download-first':125});self.assertEqual(code,125)
        self.assertEqual(len(calls),2)
    def test_no_remaining_budget(self):
        calls=[]
        code=m.pipeline(lambda *a:(calls.append(a) or 0),lambda *a:[],[],[],lambda:100,lambda *a:self.fail())
        self.assertEqual(code,124);self.assertEqual(len(calls),1)
    def test_normal_native_security_flags(self):
        options=m.apt_options()
        for expected in ('APT::Get::AllowUnauthenticated=false','Acquire::Check-Date=true','Acquire::Check-Valid-Until=true','APT::Update::Error-Mode=any'):
            self.assertIn(expected,options)

class MicrosoftCatalog(unittest.TestCase):
    now=datetime(2026,11,29,tzinfo=timezone.utc)
    def test_transaction_allows_cold_private_indices_to_resolve(self):
        with patch.object(m.subprocess,'check_output',return_value='Inst selected (1 Ubuntu:26.04 [amd64])\n') as check:
            self.assertEqual(m.transaction(['-o','Dir::State::lists=/tmp/private'],['required']),
                             ['Inst selected (1 Ubuntu:26.04 [amd64])'])
        self.assertEqual(check.call_args.kwargs['timeout'],30)

    def test_current_release_without_optional_valid_until_is_accepted(self):
        m.validate_release_current('Date: Fri, 27 Nov 2026 12:52:57 +0000\n',self.now)
    def test_expired_and_stale_catalogs_are_rejected(self):
        for release in (
            'Date: Sat, 28 Nov 2026 00:00:00 +0000\nValid-Until: Sat, 28 Nov 2026 12:00:00 +0000\n',
            'Date: Sat, 01 Jan 2000 00:00:00 +0000\n',
        ):
            with self.subTest(release=release):
                with self.assertRaisesRegex(ValueError,'microsoft-catalog-not-current'):
                    m.validate_release_current(release,self.now)
    def test_dependency_closure_includes_already_satisfied_dependencies(self):
        dependencies='''lsof\n  Depends: libc6\n |Depends: libtirpc3\n  Depends: <virtual-abi>\n'''
        installed='installed-provider\tvirtual-abi\tii \n'
        transaction=['Inst selected-provider (1 Ubuntu:26.04 [amd64])']
        selected='Package: selected-provider\nProvides: selected-virtual\n\n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,installed,selected]):
            self.assertEqual(m.dependency_closure_names([],['lsof'],transaction),
                             {'lsof','libc6','libtirpc3','virtual-abi','installed-provider','selected-provider'})

    def test_unresolved_virtual_dependency_fails_closed(self):
        with patch.object(m.subprocess,'check_output',side_effect=['Depends: <unknown-abi>\n','']):
            with self.assertRaisesRegex(ValueError,'ambiguous-virtual-dependency'):
                m.dependency_closure_names([],['required'])

    def test_recursive_virtual_candidates_are_retained(self):
        dependencies='''required
  Depends: <virtual-from-recursive-branch>
    available-provider
'''
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,'']):
            self.assertEqual(m.dependency_closure_names([],['required']),
                             {'required','virtual-from-recursive-branch','available-provider'})

    def test_providerless_virtual_in_unselected_recursive_branch_is_ignored(self):
        dependencies='''required
  Depends: selected-package
unselected-recursive-package
  Depends: <providerless-virtual>
'''
        transaction=['Inst selected-package (1 Ubuntu:26.04 [amd64])']
        selected='Package: selected-package\n\n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,'',selected]):
            self.assertEqual(m.dependency_closure_names([],['required'],transaction),
                             {'required','selected-package','providerless-virtual'})

    def test_providerless_candidate_edge_of_installed_package_is_ignored(self):
        dependencies='''required
  Depends: selected-package
installed-but-unselected-candidate
  Depends: <providerless-candidate-virtual>
'''
        transaction=['Inst selected-package (1 Ubuntu:26.04 [amd64])']
        installed='installed-but-unselected-candidate\t\tii \n'
        selected='Package: selected-package\n\n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,installed,selected]):
            self.assertEqual(m.dependency_closure_names([],['required'],transaction),
                             {'required','selected-package','providerless-candidate-virtual'})

    def test_unselected_virtual_alternative_does_not_make_closure_ambiguous(self):
        dependencies='''required\n |Depends: <unselected-virtual>\n  Depends: selected-package\n'''
        installed='selected-package\t\tii \n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,installed]):
            self.assertEqual(m.dependency_closure_names([],['required']),
                             {'required','unselected-virtual','selected-package'})

    def test_concrete_transaction_disambiguates_recursive_virtual_branch(self):
        dependencies='''required\n  Depends: <recursive-virtual>\n'''
        transaction=['Inst selected-package (1 Ubuntu:26.04 [amd64])']
        installed=''
        selected='Package: selected-package\nProvides: recursive-virtual\n\n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,installed,selected]):
            self.assertEqual(m.dependency_closure_names([],['required'],transaction),
                             {'required','recursive-virtual','selected-package'})

    def test_installed_provider_of_leading_alternative_survives_unrelated_transaction(self):
        dependencies='''required\n |Depends: <virtual-a>\n  Depends: fallback-a\n'''
        installed='actual-provider-a\tvirtual-a\tii \n'
        transaction=['Conf unrelated-pending (1 Ubuntu:26.04 [amd64])']
        selected='Package: unrelated-pending\n\n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,installed,selected]):
            self.assertEqual(m.dependency_closure_names([],['required'],transaction),
                             {'required','virtual-a','fallback-a','actual-provider-a','unrelated-pending'})

    def test_unrelated_transaction_does_not_resolve_mandatory_virtual(self):
        dependencies='''required\n  Depends: <virtual-a>\n'''
        transaction=['Inst unrelated-pending (1 Ubuntu:26.04 [amd64])']
        selected='Package: unrelated-pending\n\n'
        with patch.object(m.subprocess,'check_output',side_effect=[dependencies,'',selected]):
            with self.assertRaisesRegex(ValueError,'ambiguous-virtual-dependency'):
                m.dependency_closure_names([],['required'],transaction)

class OwnProcesses(unittest.TestCase):
    def test_native_failure_status(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(m.supervise([sys.executable,'-c','raise SystemExit(100)'],2,Path(d)/'log'),100)
    def test_timeout_reaps_detached_child_and_releases_real_lock(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);lock=root/'apt.lock';pidfile=root/'child.json';ready=root/'ready'
            child=f'''import fcntl,os,pathlib,signal,time,json
f=open({str(lock)!r},'w');fcntl.lockf(f,fcntl.LOCK_EX)
signal.signal(signal.SIGTERM,signal.SIG_IGN)
pathlib.Path({str(pidfile)!r}).write_text(json.dumps(os.getpid()))
pathlib.Path({str(ready)!r}).touch()
time.sleep(60)
'''
            parent=f'''import subprocess,sys,time,pathlib
subprocess.Popen([sys.executable,'-c',{child!r}],start_new_session=True)
while not pathlib.Path({str(ready)!r}).exists():time.sleep(.01)
time.sleep(60)
'''
            start=time.monotonic();code=m.supervise([sys.executable,'-c',parent],.4,root/'log')
            self.assertEqual(code,124);self.assertLess(time.monotonic()-start,2.5)
            pid=json.loads(pidfile.read_text())
            with self.assertRaises(ProcessLookupError):os.kill(pid,0)
            with lock.open('r+') as stream:fcntl.lockf(stream,fcntl.LOCK_EX|fcntl.LOCK_NB)
    def test_term_handler_zero_is_still_timeout(self):
        with tempfile.TemporaryDirectory() as d:
            script='import signal,sys,time;signal.signal(signal.SIGTERM,lambda *_:sys.exit(0));time.sleep(60)'
            self.assertEqual(m.supervise([sys.executable,'-c',script],.2,Path(d)/'log'),124)

class Unsupported(unittest.TestCase):
    def test_only_exact_microsoft_403_is_recoverable(self):
        target='https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/InRelease'
        evidence=f'Err:6 {target}\n  403  Forbidden [IP: 127.0.0.1 443]\nE: Failed to fetch {target}  403  Forbidden\n'
        self.assertTrue(m.microsoft_403_only(evidence))
        release=evidence.replace('/InRelease', '/Release')
        self.assertTrue(m.microsoft_403_only(release))
        no_fetch='Err:7 https://packages.microsoft.com/ubuntu/26.04/prod resolute Release\n  403  Forbidden [IP: 127.0.0.1 443]\nE: The repository does not have a Release file.\n'
        self.assertTrue(m.microsoft_403_only(no_fetch))
        self.assertFalse(m.microsoft_403_only(evidence.replace('403  Forbidden', '429  Too Many Requests')))
        self.assertFalse(m.microsoft_403_only(evidence + 'E: Failed to fetch https://archive.ubuntu.com/missing  404\n'))
        self.assertFalse(m.microsoft_403_only(no_fetch + 'Err:8 https://archive.ubuntu.com/missing\n  404 Not Found\n'))
        mixed=('Err:5 https://archive.ubuntu.com/ubuntu resolute InRelease\n  403 Forbidden\n' +
               evidence.replace('403  Forbidden\n','503  Service Unavailable\n'))
        self.assertFalse(m.microsoft_403_only(mixed))

    def test_resolved_names_include_arch_qualified_transaction_packages(self):
        rows=['Inst lsof:amd64 (1 Ubuntu:26.04 [amd64])', 'Conf libc6 (2 Ubuntu:26.04 [amd64])']
        self.assertEqual(m.resolved_package_names(rows), {'lsof', 'libc6'})

    def test_only_exact_runner_microsoft_source_is_an_independence_candidate(self):
        exact=('deb [arch=amd64,arm64,armhf signed-by=/usr/share/keyrings/microsoft-prod.gpg] '
               'https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n')
        self.assertTrue(m.unrelated_microsoft_source(exact))
        for changed in (
            exact.replace('resolute main', 'resolute main universe'),
            exact.replace('microsoft-prod.gpg', 'other.gpg'),
            exact.replace('/26.04/', '/24.04/'),
            exact + 'deb https://example.invalid resolute main\n',
        ):
            self.assertFalse(m.unrelated_microsoft_source(changed))

    def test_source_set_requires_exactly_one_recognised_microsoft_feed(self):
        exact=('deb [arch=amd64,arm64,armhf signed-by=/usr/share/keyrings/microsoft-prod.gpg] '
               'https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n')
        with tempfile.TemporaryDirectory() as d:
            parts=Path(d)/'sources.list.d';parts.mkdir()
            (parts/'microsoft-prod.list').write_text(exact)
            self.assertTrue(m.has_unrelated_microsoft_source(Path(d)))
            (parts/'second.list').write_text(exact)
            self.assertFalse(m.has_unrelated_microsoft_source(Path(d)))

    def test_missing_or_unrecognised_profile_never_runs_apt(self):
        with tempfile.TemporaryDirectory() as d,patch.object(m,'pipeline') as pipeline:
            self.assertEqual(m.main('chromium',time.monotonic_ns()//1000000+500000,Path(d)),78)
            pipeline.assert_not_called()
    def test_incomplete_azure_or_plain_list_preserves_legacy(self):
        from test_ubuntu_mirror_candidate import SOURCES
        for mirrors in ('https://azure.archive.ubuntu.com/ubuntu/\tpriority:1\n',m.__dict__.get('FIRST','http://us-east-2.ec2.archive.ubuntu.com/ubuntu/')+'\nhttps://archive.ubuntu.com/ubuntu/\n'):
            with tempfile.TemporaryDirectory() as d,patch.object(m,'pipeline') as pipeline:
                root=Path(d);(root/'sources.list.d').mkdir();(root/'sources.list.d/ubuntu.sources').write_text(SOURCES)
                (root/'apt-mirrors.txt').write_text(mirrors)
                self.assertEqual(m.main('chromium',time.monotonic_ns()//1000000+500000,root),78)
                pipeline.assert_not_called()
    def test_workflow_and_existing_outer_boundary_unchanged(self):
        workflow=(ROOT/'.github/workflows/ci-test-e2e.yml').read_bytes()
        infrastructure=(ROOT/'.github/workflows/ci-infrastructure.yml').read_bytes()
        # Checkout is shallow in CI: assert the supported contract directly,
        # never require an unavailable historical parent object.
        import re
        declared=re.findall(rb'^        project: \[([^\]]+)\]',workflow,re.M)
        self.assertEqual(len(declared),1)
        rows=[v.strip() for v in declared[0].decode().split(',')]
        expected='basic core-1 core-2 core-3 core-4 core-4b core-5 core-6 core-7 core-8 new-1 new-2-1 new-2-2 new-3a new-3b new-4-1 new-4-2 new-5 auth utils server yjs tables-1 tables-2 schedule onprem firefox-selection-core-4 firefox-selection-core-4b firefox-selection-new firefox-selection-basic'.split()
        self.assertEqual(rows,expected)
        self.assertIn(b'  e2e-test:\n    runs-on: ubuntu-latest',workflow)
        self.assertIn(b'    needs: e2e-test\n',workflow)
        self.assertIn(b'    needs: [e2e-test, selection-coverage]\n',workflow)
        self.assertIn(b'  selection-coverage:',workflow)
        added = ("      - name: Verify mirror-only control and owned-child cleanup\n"
                 "        run: python3 -m unittest discover -s scripts/tests -p 'test_ubuntu_mirror*.py' -v\n").encode()
        self.assertEqual(workflow.count(added),0)
        self.assertEqual(infrastructure.count(added),1)
        groups=re.findall(rb"            '([^']+)'",infrastructure)
        groups=[group.decode().split(',') for group in groups
                if b'microsoft-unrelated-403' in group or b'nonroot-playwright-slow' in group or b'observed-azure-layout-failover' in group or b'observed-west-primary-ready' in group]
        self.assertEqual(len(groups),4)
        self.assertEqual(sorted(value for group in groups for value in group),sorted([
            'success','observed-layout-failover','observed-lookalike-rejected',
            'observed-unsafe-rejected','observed-total-failure-no-legacy',
            'observed-partial-fallback','observed-base-only-fallback',
            'observed-west-primary-ready','observed-west-failover','observed-west-failed-candidate',
            'observed-west-missing-candidate','observed-west-unsuitable-candidate',
            'microsoft-unrelated-403','microsoft-only-no-ubuntu','install-failure',
            'unavailable','slow','missing',
            'missing-unusable-browser','prepared-inputs-missing','prepared-inputs-mismatched',
            'observed-azure-layout-failover','observed-azure-total-failure','observed-azure-unsafe-rejected','observed-azure-security-unavailable',
            'nonroot-success','nonroot-playwright-slow']))
        self.assertEqual([len(group) for group in groups], [9, 8, 5, 5])
        self.assertIn(b'exec python3 scripts/ci/direct-runner-groups.py "${groups[@]}"', infrastructure)
        self.assertRegex(infrastructure, rb'path: \|\n\s+job_logs/direct-runner-os-regression\*\.log\n\s+job_logs/runner-public-apt-evidence\.json')
        self.assertIn(b'    timeout-minutes: 30\n',infrastructure)
        text=(ROOT/'scripts/setup-direct-runner-os.sh').read_text()
        self.assertIn('budget=${E2E_OS_BUDGET_SECONDS:-600}',text)
        self.assertIn('budget > 600',text)
        self.assertIn('verify_required_os_packages "${required_sdk[@]}"',text)

class RealChildPipeline(unittest.TestCase):
    def test_slow_download_child_then_fallback_offline_install(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);state=root/'state';lock=root/'lock';script=root/'apt-fixture.py'
            script.write_text('''import fcntl,json,pathlib,sys,time
root=pathlib.Path(sys.argv[1]);args=sys.argv[2:]
state=root/'state';data=json.loads(state.read_text()) if state.exists() else {'downloads':0,'installs':0}
if '--download-only' in args:
    data['downloads']+=1;state.write_text(json.dumps(data))
    if '--fallback' not in args:
        with (root/'lock').open('w') as f:
            fcntl.lockf(f,fcntl.LOCK_EX);print('fixture acquisition progress',flush=True);time.sleep(60)
    else:(root/'verified-deb').write_bytes(b'fixture-deb')
elif '--no-download' in args:
    assert (root/'verified-deb').read_bytes()==b'fixture-deb'
    with (root/'lock').open('r+') as f:fcntl.lockf(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
    data['installs']+=1;state.write_text(json.dumps(data))
''')
            deadline=time.monotonic()+4
            def run(stage,argv,cap,**kwargs):
                return m.supervise([sys.executable,str(script),str(root),*argv[1:]],cap,root/'log')
            def retry(code):
                self.assertEqual(code,124)
                with lock.open('r+') as f:fcntl.lockf(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
                return ['--fallback']
            with patch.object(m,'FIRST_SECONDS',.2),patch.object(m,'RETRY_SECONDS',1),patch.object(m,'RESERVE_SECONDS',.1):
                code=m.pipeline(run,lambda *a:[],[],['fixture'],lambda:max(0,deadline-time.monotonic()),retry)
            self.assertEqual(code,0)
            self.assertEqual(json.loads(state.read_text()),{'downloads':2,'installs':1})
