"""Protocol data tests: content-addressed OCI records, no browser/service mocks."""
import importlib.util
import json
import os
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('registry', ROOT / 'scripts/ci/e2e-runtime-registry.py')
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
SOURCE = 'a' * 40
ENV = dict(GITHUB_EVENT_NAME='schedule', GITHUB_REF='refs/heads/main',
           GITHUB_REPOSITORY=r.REPO, GITHUB_SHA=SOURCE, GITHUB_RUN_ID='123',
           GITHUB_RUN_ATTEMPT='1', GITHUB_WORKFLOW_REF=r.WORKFLOW)


class RuntimeFixture(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        from e2e_runtime_registry_fixture import serve
        self.server, origin = serve(self.temp.name)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.registry = r.Registry('actor', 'token', write=True, origin=origin)
        labels = r.labels_for(SOURCE, '123', '1.65.2')
        config = r.encode({'os': 'linux', 'architecture': 'amd64', 'config': {'Labels': labels}})
        config_digest = self.store(config)
        self.body = r.encode({'schemaVersion': 2, 'mediaType': r.MANIFEST,
            'config': {'mediaType': 'application/vnd.oci.image.config.v1+json',
                       'digest': config_digest, 'size': len(config)}, 'layers': []})
        self.image_digest = self.store(self.body)
        self.proof = dict(image=r.IMAGE + '@' + self.image_digest, sourceCommit=SOURCE,
            buildRun='123', buildRunAttempt='1', producerWorkflow=r.WORKFLOW,
            playwrightVersion='1.65.2', engines=[
                dict(name=n, status='passed', revision='1255', version='159.0')
                for n in ['chromium', 'firefox']])
        self.proof['nativeAdmission'] = self.receipts()
        self.bootstrap = dict(image=r.IMAGE + '@' + self.image_digest,
                              sourceCommit=SOURCE, buildRun='123')

    def receipts(self):
        identity = r.producer_identity(ENV)
        return [dict(schema=1, image=r.IMAGE + '@' + self.image_digest, producer=identity.copy(),
            consumer=identity.copy(), project=project, browser=browser,
            startup=dict(status='passed', phase='completion', executionId='123-1',
                         nonce='b' * 32, prerequisite='ready'),
            tests=dict(status='passed', cases=3, executed=3, reportSha256='c' * 64))
            for project, browser in [('basic', 'chromium'), ('firefox-selection-basic', 'firefox')]]

    def store(self, body):
        reference = r.digest(body)
        (Path(self.temp.name) / reference).write_bytes(body)
        return reference

    def promote(self, proof=None, env=None):
        payload = r.promotion_payload(self.registry, self.image_digest,
                                      proof or self.proof, env or ENV)
        self.registry.put_good(payload)

class DailyRuntime(RuntimeFixture):
    def test_only_explicit_manifest_absence_can_bootstrap(self):
        self.assertTrue(r.absent(404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}'))
        for status, body in [(401, b'{}'), (403, b'{}'), (500, b'{}'), (404, b'{}'),
                             (404, b'{"errors":[{"code":"DENIED"}]}')]:
            self.assertFalse(r.absent(status, body))
        self.assertTrue(r.resolve(self.registry, self.bootstrap)['bootstrap'])
        (Path(self.temp.name) / self.image_digest).unlink()
        with self.assertRaises(ValueError):
            r.resolve(self.registry, self.bootstrap)

    def test_failure_before_promotion_keeps_previous_good_and_success_pins_new_digest(self):
        self.promote()
        previous = (Path(self.temp.name) / r.GOOD).read_bytes()
        proof = dict(self.proof, engines=[self.proof['engines'][0]])
        with self.assertRaises(ValueError):
            self.promote(proof=proof)
        self.assertEqual((Path(self.temp.name) / r.GOOD).read_bytes(), previous)
        # A second independently content-addressed image replaces the prior digest.
        changed = json.loads(self.body)
        changed['annotations'] = {'build': 'next-verified-build'}
        self.image_digest = self.store(r.encode(changed))
        self.proof['image'] = r.IMAGE + '@' + self.image_digest
        self.proof['nativeAdmission'] = self.receipts()
        self.promote()
        resolution = r.resolve(self.registry, self.bootstrap)
        self.assertFalse(resolution['bootstrap'])
        self.assertEqual(resolution['image'], self.proof['image'])
        self.assertNotEqual(resolution['image'], self.bootstrap['image'])

    def test_untrusted_schedule_or_incomplete_verification_cannot_promote(self):
        for key, value in [('GITHUB_EVENT_NAME', 'pull_request'), ('GITHUB_EVENT_NAME', 'push'),
                           ('GITHUB_REF', 'refs/heads/untrusted'), ('GITHUB_REPOSITORY', 'fork/outliner')]:
            with self.assertRaises(ValueError):
                self.promote(env=dict(ENV, **{key: value}))
            self.assertFalse((Path(self.temp.name) / r.GOOD).exists())

    def test_http_auth_server_and_integrity_errors_fail_without_bootstrap(self):
        for status, body in [(401, b'{}'), (403, b'{}'), (500, b'{}'),
                             (404, b'{"errors":[{"code":"DENIED"}]}')]:
            self.server.fault = (status, body)
            with self.assertRaises(ValueError):
                r.resolve(self.registry, self.bootstrap)
        self.server.fault = None
        self.promote()
        self.server.bad_digest = True
        with self.assertRaises(ValueError):
            r.resolve(self.registry, self.bootstrap)

    def test_malformed_pointer_or_corrupt_digest_never_falls_back(self):
        for value in [b'not-json', r.encode({'schemaVersion': 2, 'mediaType': r.MANIFEST})]:
            self.registry.put_good(value)
            with self.assertRaises((ValueError, KeyError)):
                r.resolve(self.registry, self.bootstrap)
        self.promote()
        (Path(self.temp.name) / self.image_digest).write_bytes(b'corrupt')
        with self.assertRaises(ValueError):
            r.resolve(self.registry, self.bootstrap)


if __name__ == '__main__':
    unittest.main()
