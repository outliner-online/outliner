"""Exercise the real OCI writer/resolver and independently observe pointer writes."""
import copy
import json
from pathlib import Path
import subprocess
from test_daily_e2e_runtime import RuntimeFixture, ENV, ROOT, r


class NativeAdmission(RuntimeFixture):
    def test_failed_missing_partial_stale_and_mismatched_evidence_keeps_verified_pointer(self):
        self.promote()
        previous = (Path(self.temp.name) / r.GOOD).read_bytes()
        previous_resolution = r.resolve(self.registry, self.bootstrap)
        self.server.puts.clear()
        variants = [None, [], self.proof['nativeAdmission'][:1], [{}, {}]]
        for field, bad in [('image', r.IMAGE + '@sha256:' + '0' * 64), ('browser', 'webkit'),
                           ('project', 'wrong-shard'), ('schema', 2)]:
            receipts = copy.deepcopy(self.proof['nativeAdmission'])
            receipts[0][field] = bad
            variants.append(receipts)
        for scope in ['producer', 'consumer']:
            for field, bad in [('repository', 'fork/outliner'), ('workflow', 'different-workflow'),
                               ('sourceCommit', '0' * 40), ('sourceRef', 'refs/heads/old'),
                               ('runId', '122'), ('runAttempt', '2')]:
                receipts = copy.deepcopy(self.proof['nativeAdmission'])
                receipts[0][scope][field] = bad
                variants.append(receipts)
        for scope, field, bad in [('startup', 'status', 'failed'), ('startup', 'phase', 'readiness'),
                                  ('startup', 'prerequisite', 'pm2'), ('startup', 'executionId', '123-0'),
                                  ('startup', 'nonce', ''), ('tests', 'status', 'not-started'),
                                  ('tests', 'cases', 0), ('tests', 'executed', 2),
                                  ('tests', 'reportSha256', '')]:
            receipts = copy.deepcopy(self.proof['nativeAdmission'])
            receipts[0][scope][field] = bad
            variants.append(receipts)
        for receipts in variants:
            with self.subTest(receipts=receipts):
                proof = dict(self.proof, nativeAdmission=receipts)
                with self.assertRaises((ValueError, KeyError, TypeError)):
                    self.promote(proof)
                self.assertEqual(self.server.puts, [])
                self.assertEqual((Path(self.temp.name) / r.GOOD).read_bytes(), previous)
                self.assertEqual(r.resolve(self.registry, self.bootstrap), previous_resolution)

    def test_browser_probe_from_another_attempt_or_workflow_cannot_promote(self):
        for field, bad in [('buildRunAttempt', '2'), ('producerWorkflow', 'other')]:
            with self.assertRaises(ValueError):
                self.promote(dict(self.proof, **{field: bad}))
            self.assertEqual(self.server.puts, [])

    def test_candidate_resolution_is_read_only_and_requires_actual_trusted_labels(self):
        result = r.candidate_resolution(self.registry, self.image_digest, '1.65.2', ENV)
        self.assertTrue(result['admission'])
        self.assertEqual(result['image'], self.proof['image'])
        self.assertEqual(result['buildRunAttempt'], '1')
        self.assertEqual(self.server.puts, [])
        for key, bad in [('GITHUB_WORKFLOW_REF', 'different'), ('GITHUB_EVENT_NAME', 'pull_request'),
                         ('GITHUB_RUN_ID', '124'), ('GITHUB_SHA', 'b' * 40)]:
            with self.assertRaises(ValueError):
                r.candidate_resolution(self.registry, self.image_digest, '1.65.2', dict(ENV, **{key: bad}))
        self.assertEqual(self.server.puts, [])

    def test_only_trusted_scheduled_and_manual_producers_can_admit_and_promote(self):
        script = '''
const assert = require('node:assert/strict');
const {resolvedManifest}=require('./scripts/ci/verify-e2e-runtime.cjs');
const contract=require('./.github/container/e2e-runtime.json');
const env=JSON.parse(process.argv[1]);
assert.equal(resolvedManifest(contract,env).image,JSON.parse(env.E2E_RUNTIME_RESOLUTION).image);
for (const [name,value] of Object.entries({GITHUB_EVENT_NAME:'pull_request', GITHUB_REF:'refs/pull/1/merge',
 GITHUB_REPOSITORY:'fork/outliner', GITHUB_WORKFLOW_REF:'other', GITHUB_RUN_ATTEMPT:'2'})) {
 assert.throws(()=>resolvedManifest(contract,{...env,[name]:value}));
}
'''
        for event in ('schedule', 'workflow_dispatch'):
            with self.subTest(event=event):
                env = dict(ENV, GITHUB_EVENT_NAME=event)
                result = r.candidate_resolution(self.registry, self.image_digest, '1.65.2', env)
                env['E2E_RUNTIME_RESOLUTION'] = json.dumps(result)
                process = subprocess.run(['node', '-e', script, json.dumps(env)], cwd=ROOT,
                                         capture_output=True, text=True, timeout=5)
                self.assertEqual(process.returncode, 0, process.stderr)
                self.server.puts.clear()
                r.promote(self.registry, self.image_digest, self.proof, env)
                self.assertEqual(len(self.server.puts), 1)
                self.assertEqual(r.resolve(self.registry, self.bootstrap)['image'], result['image'])

    def test_manual_dispatch_cannot_bypass_main_identity_or_native_evidence(self):
        env = dict(ENV, GITHUB_EVENT_NAME='workflow_dispatch')
        for key, bad in [('GITHUB_REF', 'refs/heads/feature'), ('GITHUB_REF', 'refs/tags/main'),
                         ('GITHUB_REPOSITORY', 'fork/outliner'), ('GITHUB_WORKFLOW_REF', 'other')]:
            with self.subTest(key=key, bad=bad):
                untrusted = dict(env, **{key: bad})
                with self.assertRaises(r.ProtocolError):
                    r.candidate_resolution(self.registry, self.image_digest, '1.65.2', untrusted)
                with self.assertRaises(r.ProtocolError):
                    r.promote(self.registry, self.image_digest, self.proof, untrusted)
        with self.assertRaises(r.ProtocolError):
            r.promote(self.registry, self.image_digest, dict(self.proof, nativeAdmission=[]), env)
        self.assertEqual(self.server.puts, [])
