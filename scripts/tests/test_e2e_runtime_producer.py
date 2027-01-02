"""Trusted producer triggers and both ordinary consumer entrypoints; no network needed."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('registry', ROOT / 'scripts/ci/e2e-runtime-registry.py')
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def workflow(name):
    return yaml.safe_load((ROOT / '.github/workflows' / name).read_text())


class Producer(unittest.TestCase):
    def test_scheduled_and_manual_main_serialized_and_final_verified_promotion(self):
        producer = workflow('e2e-runtime.yml')
        triggers = producer.get('on', producer.get(True))
        self.assertEqual(triggers, {'schedule': [{'cron': '37 18 * * *'}], 'workflow_dispatch': None})
        self.assertEqual(producer['concurrency'], {'group': 'e2e-runtime-good-v1', 'cancel-in-progress': False})
        job = producer['jobs']['build-candidate']
        self.assertEqual(job['permissions'], {'contents': 'read', 'packages': 'write'})
        self.assertEqual(job['if'], "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') "
                         "&& github.repository == 'outliner-online/outliner' && github.ref == 'refs/heads/main'")
        steps = job['steps']
        promotion = producer['jobs']['promote-verified-runtime']
        self.assertEqual(promotion['needs'], ['build-candidate', 'native-admission', 'native-negative-admission'])
        self.assertEqual(promotion['permissions'], {'contents': 'read', 'packages': 'write'})
        promote = promotion['steps'][-1]
        self.assertIn('e2e-runtime-registry.py promote', promote['run'])
        self.assertNotIn('if', promote)
        self.assertNotIn('continue-on-error', promote)
        self.assertEqual(promote['run'].count('--native-proof'), 2)
        probe = next(s for s in steps if s.get('name') == 'Validate exact candidate OS and both actual browser engines offline')
        self.assertIn('docker run --rm --network none', probe['run'])
        self.assertIn('"$image"', probe['run'])
        self.assertIn('probe-e2e-runtime.cjs', probe['run'])
        self.assertIn('-e GITHUB_RUN_ATTEMPT', probe['run'])
        admission = producer['jobs']['native-admission']
        self.assertEqual(admission['permissions'], {'contents': 'read', 'packages': 'read'})
        self.assertEqual(admission['strategy']['matrix']['project'], ['basic', 'firefox-selection-basic'])
        self.assertEqual(admission['needs'], 'build-candidate')
        self.assertIn('needs.build-candidate.outputs.digest', admission['container']['image'])
        self.assertEqual(next(s for s in admission['steps'] if s.get('uses') == './.github/actions/setup-e2e-deps')['with'],
                         {'runtime': 'prebuilt', 'browser': '${{ env.E2E_BROWSER }}'})
        commands = '\n'.join(s.get('run', '') for s in admission['steps'])
        for command in ['bash scripts/ci/run-e2e-startup.sh', 'verify-startup-evidence.py --require-success',
                        'node scripts/run-firefox-selection.mjs --project=firefox-selection-basic',
                        'npm run github:test:e2e -- --project=basic', 'record-runtime-admission.py']:
            self.assertIn(command, commands)
        self.assertNotRegex(commands, 'apt-get|install-deps|--with-deps')
        build = next(s for s in steps if s.get('id') == 'build')
        self.assertEqual(build['uses'], './.github/actions/publish-runtime-candidate')
        self.assertEqual(build['with']['runtime'], 'e2e-runtime')
        publisher = yaml.safe_load((ROOT / '.github/actions/publish-runtime-candidate/action.yml').read_text())
        build = next(s for s in publisher['runs']['steps'] if s.get('id') == 'build')['with']
        self.assertEqual(build['outputs'], 'type=image,push=true,oci-mediatypes=true')
        self.assertEqual(build['platforms'], 'linux/amd64')
        self.assertIs(build['provenance'], False)
        self.assertEqual(build['tags'], '${{ steps.identity.outputs.tag }}')
        dockerfile = (ROOT / '.github/container/Dockerfile.e2e-runtime').read_text()
        self.assertNotIn('npm ci', dockerfile)
        self.assertNotIn('COPY client', dockerfile)
        self.assertIn('/usr/local/bin/install-e2e-os', dockerfile)
        probe_source = (ROOT / 'scripts/ci/probe-e2e-runtime.cjs').read_text()
        self.assertIn('["chromium", "firefox"]', probe_source)
        self.assertIn('await sdk[name].launch', probe_source)

    def test_container_steps_verify_the_checkout_even_when_the_runner_owns_the_mount(self):
        jobs = workflow('e2e-runtime.yml')['jobs']
        for job in ('native-admission', 'native-negative-admission'):
            step = next(s for s in jobs[job]['steps'] if s.get('name') == 'Initialize native consumer evidence')
            with self.subTest(job=job), tempfile.TemporaryDirectory() as home:
                root = Path(home) / 'checkout'
                subprocess.run(['git', 'init', '-q', str(root)], check=True)
                subprocess.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
                                'commit', '-qm', 'Runtime fixture', '--allow-empty'], cwd=root, check=True)
                sha = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
                env = dict(os.environ, HOME=home, GIT_TEST_ASSUME_DIFFERENT_OWNER='1',
                           GITHUB_WORKSPACE=str(root), GITHUB_SHA=sha, GITHUB_ENV=str(root / 'env'),
                           E2E_PROJECT='basic', E2E_EXECUTION_ID='123-1', RESOLUTION='{}')
                subprocess.run(['bash', '-c', step['run']], cwd=root, env=env, check=True)
                # The later receipt and negative control also read HEAD in a new process.
                self.assertEqual(subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root,
                                                         env=env, text=True).strip(), sha)
                env['GITHUB_SHA'] = '0' * 40
                self.assertNotEqual(subprocess.run(['bash', '-c', step['run']], cwd=root, env=env).returncode, 0)

    def test_negative_native_control_is_required_read_only_and_uses_the_exact_candidate(self):
        producer = workflow('e2e-runtime.yml')
        control = producer['jobs']['native-negative-admission']
        self.assertEqual(control['needs'], ['build-candidate', 'native-admission'])
        self.assertEqual(control['permissions'], {'contents': 'read', 'packages': 'read'})
        self.assertEqual(control['container']['image'], producer['jobs']['native-admission']['container']['image'])
        self.assertEqual(control['timeout-minutes'], 45)
        commands = '\n'.join(step.get('run', '') for step in control['steps'])
        self.assertIn('verify-runtime-negative-admission.py --digest "$CANDIDATE_DIGEST"', commands)
        self.assertNotRegex(commands, 'apt-get|install-deps|--with-deps|npm run github:test:e2e')
        self.assertFalse(any(step.get('continue-on-error') for step in control['steps']))
        downloads = [step['with']['name'] for step in control['steps']
                     if step.get('uses') == 'actions/download-artifact@v8']
        self.assertEqual(len(downloads), 3)
        self.assertTrue(all('${{ github.run_id }}-${{ github.run_attempt }}' in name for name in downloads))
        upload = control['steps'][-1]
        self.assertEqual(upload['if'], 'always()')
        self.assertEqual(upload['with']['path'], 'job_logs/runtime-negative-control/')
        self.assertEqual(upload['with']['if-no-files-found'], 'error')

    def test_both_normal_entrypoints_resolve_once_and_never_build_or_use_pointer(self):
        parent = workflow('ci.yml')['jobs']['e2e-test']
        self.assertEqual(parent['uses'], './.github/workflows/ci-test-e2e.yml')
        consumer = workflow('ci-test-e2e.yml')
        triggers = consumer.get('on', consumer.get(True))
        self.assertIn('workflow_call', triggers)
        self.assertIn('workflow_dispatch', triggers)
        resolve = consumer['jobs']['resolve-runtime']
        self.assertEqual(resolve['permissions'], {'contents': 'read', 'packages': 'read'})
        command = resolve['steps'][-1]
        self.assertEqual(command['run'], 'python3 scripts/ci/e2e-runtime-registry.py resolve')
        self.assertEqual(command['env']['GH_TOKEN'], '${{ github.token }}')
        job = consumer['jobs']['e2e-test']
        self.assertEqual(job['needs'], 'resolve-runtime')
        self.assertEqual(job['container']['image'], '${{ needs.resolve-runtime.outputs.image }}')
        for item in [resolve, job]:
            self.assertNotEqual(item['permissions'].get('packages'), 'write')
            self.assertNotRegex(str(item), 'build-push-action|docker build|apt-get|runtime-registry.py promote')
        self.assertNotIn('e2e-runtime-good-v1', job['container']['image'])

    def test_bootstrap_error_classification_and_trusted_labels(self):
        self.assertTrue(r.absent(404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}'))
        for code, body in [(401, b'{}'), (403, b'{}'), (500, b'{}'), (404, b'{}'),
                           (404, b'{"errors":[{"code":"DENIED"}]}')]:
            self.assertFalse(r.absent(code, body))
        labels = r.labels_for('a' * 40, '123', '1.65.2')
        self.assertEqual(r.validate_labels(labels), labels)
        for key, value in [(r.PREFIX + 'ref', 'refs/heads/pr'), (r.PREFIX + 'workflow', 'untrusted'),
                           ('org.opencontainers.image.revision', 'not-a-sha')]:
            with self.assertRaises(ValueError):
                r.validate_labels(dict(labels, **{key: value}))

    def test_consumer_resolution_fails_closed_without_old_image_fallback(self):
        script = r'''
const assert=require('node:assert/strict');
const {resolvedManifest}=require('./scripts/ci/verify-e2e-runtime.cjs');
const contract=require('./.github/container/e2e-runtime.json');
assert.throws(()=>resolvedManifest(contract,{}));
const record={image:'ghcr.io/outliner-online/outliner@sha256:'+'a'.repeat(64),
 sourceCommit:'b'.repeat(40),buildRun:'123',bootstrap:false,pointerDigest:'sha256:'+'c'.repeat(64)};
const resolve=r=>resolvedManifest(contract,{E2E_RUNTIME_RESOLUTION:JSON.stringify(r)});
assert.equal(resolve(record).image,record.image);
assert.throws(()=>resolve({...record,image:'ghcr.io/outliner-online/outliner:e2e-runtime-good-v1'}));
assert.throws(()=>resolve({...record,pointerDigest:''}));
assert.throws(()=>resolve({...record,bootstrap:true}));
assert.equal(resolve({...record,image:contract.image,bootstrap:true}).image,contract.image);
'''
        result = subprocess.run(['node', '-e', script], cwd=ROOT, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
