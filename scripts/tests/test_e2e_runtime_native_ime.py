"""Exercise the workflow boundaries and both OCI pointers against a loopback registry."""
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_daily_e2e_runtime import ENV, ROOT, RuntimeFixture, r
from test_e2e_runtime_producer import workflow


class NativeImeRegistry(RuntimeFixture):
    def candidate_image(self, env):
        labels = r.ime_labels(env['GITHUB_SHA'], env['GITHUB_RUN_ID'], env['GITHUB_RUN_ATTEMPT'])
        config = r.encode({'os': 'linux', 'architecture': 'amd64', 'config': {'Labels': labels}})
        manifest = json.loads(self.body)
        manifest['config'].update(digest=self.store(config), size=len(config))
        reference = self.store(r.encode(manifest))
        proof = dict(schema=1, producer=r.producer_identity(env), image=r.IMAGE + '@' + reference,
                     os='ubuntu-24.04', firefox=dict(status='passed', stages=3, controls='passed', version='150.0'),
                     chrome=dict(status='passed', prediction='observed', version='150.0.1.2'), failedLaunchRejected=True)
        return reference, proof

    def test_bootstrap_failure_and_promotion_are_independent(self):
        self.promote()
        self.assertRaises(r.ProtocolError, r.resolve, self.registry, native_ime=True)
        first, proof = self.candidate_image(ENV)
        receipt = Path(self.temp.name) / 'ime-receipt.json'
        r.promote(self.registry, first, proof, ENV, native_ime=True, validate_only=True, receipt_path=receipt)
        r.promote(self.registry, first, proof, ENV, native_ime=True, receipt_path=receipt)
        ordinary_before = r.resolve(self.registry, self.bootstrap)
        ime_before = r.resolve(self.registry, native_ime=True)
        qualified = dict(pointerDigest=ime_before['pointerDigest'], image=ime_before['image'])
        previous = {tag: (Path(self.temp.name) / tag).read_bytes() for tag in (r.GOOD, r.IME_GOOD)}
        original_writes = self.server.puts.copy()

        def assert_prior_consumers():
            for tag, body in previous.items():
                self.assertEqual((Path(self.temp.name) / tag).read_bytes(), body)
            self.assertEqual(r.resolve(self.registry, self.bootstrap), ordinary_before)
            self.assertEqual(r.resolve(self.registry, native_ime=True), ime_before)
            self.assertEqual(r.resolve(self.registry, native_ime=True, qualification=qualified), ime_before)

        later = dict(ENV, GITHUB_RUN_ATTEMPT='2')
        second, proof = self.candidate_image(later)
        self.assertNotEqual(first, second)
        for invalid in (dict(proof, firefox={'status': 'failed'}), {k: v for k, v in proof.items() if k != 'chrome'},
                        dict(proof, image=r.IMAGE + '@' + first), dict(proof, failedLaunchRejected=False)):
            with self.assertRaises(r.ProtocolError):
                r.promote(self.registry, second, invalid, later, native_ime=True, receipt_path=receipt)
        with self.assertRaisesRegex(r.ProtocolError, 'publication receipt mismatch'):
            r.promote(self.registry, second, proof, later, native_ime=True, receipt_path=receipt)
        with self.assertRaises(r.ProtocolError):
            r.promote(self.registry, second, proof, dict(later, GITHUB_EVENT_NAME='pull_request'),
                      native_ime=True, receipt_path=receipt)
        with self.assertRaises(r.ProtocolError):
            r.promote(self.registry, self.image_digest, dict(proof, image=r.IMAGE + '@' + self.image_digest),
                      later, native_ime=True, receipt_path=receipt)
        r.promote(self.registry, second, proof, later, validate_only=True, native_ime=True, receipt_path=receipt)
        self.assertEqual(self.server.puts, original_writes)
        assert_prior_consumers()

        # The verified index was archived, but replacement of the candidate tag failed.
        self.server.reject_put = r.IME_GOOD
        with self.assertRaisesRegex(r.ProtocolError, 'Pointer promotion failed'):
            r.promote(self.registry, second, proof, later, native_ime=True, receipt_path=receipt)
        self.assertEqual(len(self.server.puts), len(original_writes) + 1)
        assert_prior_consumers()

        self.server.reject_put = None
        r.promote(self.registry, second, proof, later, native_ime=True, receipt_path=receipt)
        self.assertEqual(r.resolve(self.registry, native_ime=True)['image'], r.IMAGE + '@' + second)
        self.assertEqual(r.resolve(self.registry, native_ime=True, qualification=qualified), ime_before)
        self.assertEqual(r.resolve(self.registry, self.bootstrap), ordinary_before)

    def test_existing_v1_index_resolves_without_a_receipt_or_attempt(self):
        self.promote()
        old_reader_labels = r.labels_for(ENV['GITHUB_SHA'], ENV['GITHUB_RUN_ID'], '1.65.2')
        old_reader_labels[r.PREFIX + 'verified'] = 'chromium,firefox'
        pointer = json.loads((Path(self.temp.name) / r.GOOD).read_bytes())
        self.assertEqual(pointer['annotations'], old_reader_labels)
        self.assertFalse((Path(self.temp.name) / 'ime-receipt.json').exists())
        resolution = r.resolve(self.registry, self.bootstrap)
        self.assertEqual(resolution['image'], self.bootstrap['image'])
        self.assertNotIn('buildRunAttempt', resolution)

    def test_wrong_pointer_type_cannot_cross_resolve(self):
        self.promote()
        pointer = Path(self.temp.name) / r.IME_GOOD
        pointer.write_bytes((Path(self.temp.name) / r.GOOD).read_bytes())
        with self.assertRaises((ValueError, KeyError)):
            r.resolve(self.registry, native_ime=True)


class NativeImeWorkflow(unittest.TestCase):
    def test_ordinary_pointer_wire_format_keeps_exact_legacy_annotations(self):
        source, image = ENV['GITHUB_SHA'], 'sha256:' + 'b' * 64
        labels = {
            'org.opencontainers.image.source': 'https://github.com/outliner-online/outliner',
            'org.opencontainers.image.revision': source,
            'io.outliner.runtime.workflow': r.WORKFLOW,
            'io.outliner.runtime.ref': 'refs/heads/main',
            'io.outliner.runtime.contract': '1',
            'io.outliner.runtime.run': '123',
            'io.outliner.runtime.playwright': '1.65.2',
            'io.outliner.runtime.verified': 'chromium,firefox',
        }
        ordinary = json.loads(r.pointer_payload(image, 350, r.labels_for(source, '123', '1.65.2'), 'chromium,firefox'))
        self.assertEqual(ordinary, dict(schemaVersion=2, mediaType=r.INDEX, annotations=labels,
                                       manifests=[dict(mediaType=r.MANIFEST, digest=image, size=350,
                                                       platform=dict(os='linux', architecture='amd64'))]))
        ime = json.loads(r.pointer_payload(image, 350, r.ime_labels(source, '123', '2'), r.IME_VERIFIED))
        self.assertEqual(ime['annotations'][r.PREFIX + 'attempt'], '2')
        self.assertNotIn(r.PREFIX + 'playwright', ime['annotations'])

        # Feed the v1 resolver's output shape through the real Playwright job's
        # manifest reader with no Actions receipt or producer attempt available.
        output = io.StringIO()
        resolution = dict(image=r.IMAGE + '@' + image, sourceCommit=source, buildRun='123',
                          bootstrap=False, pointerDigest=r.digest(r.encode(ordinary)))
        r.write_resolution(resolution, output)
        fields = dict(line.split('=', 1) for line in output.getvalue().splitlines())
        self.assertEqual(set(fields), {'image', 'resolution'})
        selected = subprocess.check_output(
            ['node', '-e', """
const { resolvedManifest } = require('./scripts/ci/verify-e2e-runtime.cjs');
const contract = require('./.github/container/e2e-runtime.json');
const env = { E2E_RUNTIME_RESOLUTION: process.argv[1] };
process.stdout.write(resolvedManifest(contract, env).image);
""", fields['resolution']], cwd=ROOT, text=True)
        self.assertEqual(selected, fields['image'])

    def test_incomplete_or_untrusted_proof_fails_before_registry_io(self):
        reference = 'sha256:' + 'a' * 64
        proof = dict(schema=1, producer=r.producer_identity(ENV), image=r.IMAGE + '@' + reference,
                     os='ubuntu-24.04', firefox=dict(status='passed', stages=3, controls='passed', version='150.0'),
                     chrome=dict(status='failed'), failedLaunchRejected=True)
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / 'prior-promotion.json'
            prior = r.encode(dict(schema=1, image=r.IMAGE + '@sha256:' + 'b' * 64, run='122-1'))
            receipt.write_bytes(prior)
            for validate_only in (True, False):
                with self.assertRaisesRegex(r.ProtocolError, 'Incomplete Native IME browser proof'):
                    r.promote(None, reference, proof, ENV, validate_only=validate_only, native_ime=True, receipt_path=receipt)
            self.assertEqual(receipt.read_bytes(), prior)
        with self.assertRaisesRegex(r.ProtocolError, 'Only scheduled or manual runs'):
            r.ime_promotion_payload(None, reference, proof, dict(ENV, GITHUB_EVENT_NAME='pull_request'))

    def test_daily_producer_and_manual_and_pr_consumers_use_distinct_trust_boundaries(self):
        producer = workflow('e2e-runtime.yml')['jobs']
        regular, ime = (producer[key] for key in ('build-candidate', 'build-native-ime-candidate'))
        self.assertEqual(ime['if'], regular['if'])
        build = [next(step for step in job['steps'] if step.get('id') == 'build') for job in (regular, ime)]
        self.assertEqual(build[0]['uses'], build[1]['uses'])
        self.assertNotEqual(build[0]['with']['runtime'], build[1]['with']['runtime'])
        output = io.StringIO()
        r.write_build_identity(dict(ENV, RUNTIME_KIND='native-ime-runtime'), output)
        self.assertIn(':native-ime-runtime-candidate-123-1', output.getvalue())
        promote = producer['promote-verified-native-ime-runtime']
        self.assertEqual(promote['needs'], 'build-native-ime-candidate')
        self.assertIn('promote --native-ime', promote['steps'][-1]['run'])
        self.assertIn('--network none', ime['steps'][-2]['run'])

        consumer = workflow('native-ime-regression.yml')
        triggers = consumer.get('on', consumer.get(True))
        self.assertTrue(triggers['schedule'])
        self.assertEqual(triggers['workflow_dispatch']['inputs']['ubuntu']['options'], ['auto', 'compare', 'direct', 'setup'])
        jobs = consumer['jobs']
        self.assertEqual(jobs['ubuntu-firefox-setup-regression']['strategy']['matrix']['case'],
                         ['fresh', 'repeat', 'downgrade', 'install-failure'])
        self.assertIn('needs.plan-ubuntu.outputs.setup', jobs['ubuntu-firefox-setup-regression']['if'])
        self.assertEqual(jobs['windows-firefox-microsoft-ime']['runs-on'], 'windows-2025')
        self.assertIn("github.event_name == 'pull_request'", jobs['windows-firefox-microsoft-ime']['if'])
        self.assertNotIn('pull_request_target', triggers)
        self.assertIn('.github/workflows/e2e-runtime.yml', triggers['pull_request']['paths'])
        self.assertIn('.github/actions/publish-runtime-candidate/**', triggers['pull_request']['paths'])
        for name in ('ubuntu-firefox-fcitx5-direct', 'ubuntu-firefox-fcitx5-image', 'ubuntu-firefox-fcitx5-preview'):
            self.assertEqual(jobs[name]['steps'][-1]['uses'], './.github/actions/native-ime-ubuntu')
        self.assertIn('ubuntu-firefox-fcitx5-preview', jobs['compare-ubuntu']['needs'])

    def test_effective_editor_only_change_skips_setup_but_setup_change_selects_it(self):
        script = ROOT / 'scripts/native-ime-regression/setup-changed.sh'
        checkout_step, plan_step = workflow('native-ime-regression.yml')['jobs']['plan-ubuntu']['steps']
        self.assertEqual(checkout_step['with'], {'fetch-depth': 2, 'persist-credentials': False})
        self.assertEqual(plan_step['env'], {'PR_HEAD': '${{ github.event.pull_request.head.sha }}'})
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source'
            source.mkdir()

            def git(*args, cwd=source):
                return subprocess.check_output(['git', '-C', str(cwd), '-c', 'user.name=Fixture',
                                                '-c', 'user.email=fixture@example.com', *args], text=True).strip()

            def commit_file(name):
                path = source / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('fixture')
                git('add', name)
                git('commit', '-qm', name)
                return git('rev-parse', 'HEAD')

            git('init', '-q', '-b', 'main')
            git('commit', '-qm', 'Event base before main advanced', '--allow-empty')
            stale_base = git('rev-parse', 'HEAD')
            # A setup change already on main must not trigger setup for an editor-only PR.
            base = commit_file('scripts/poc/native-ime/test-setup.sh')
            for index, (name, expected) in enumerate([
                ('client/src/components/GlobalTextArea.svelte', 'false'),
                ('scripts/poc/native-ime/setup.sh', 'true'),
                ('.github/workflows/e2e-runtime.yml', 'true'),
                ('.github/actions/publish-runtime-candidate/action.yml', 'true'),
                ('scripts/native-ime-regression/ubuntu/verify-chrome-versions.sh', 'true'),
            ]):
                with self.subTest(path=name):
                    git('checkout', '-qb', f'pr-{index}', stale_base)
                    head = commit_file(name)
                    git('checkout', '-qb', f'merge-{index}', base)
                    git('merge', '-q', '--no-ff', '-m', 'Synthetic merge', head)
                    merge = git('rev-parse', 'HEAD')
                    target = root / f'checkout-{index}'
                    git('clone', '-q', '--depth=2', '-b', f'merge-{index}', source.as_uri(), str(target))
                    self.assertEqual(git('rev-parse', '--is-shallow-repository', cwd=target), 'true')
                    self.assertEqual(git('rev-list', '--count', 'HEAD', cwd=target), '3')
                    missing = subprocess.run(['git', 'cat-file', '-e', stale_base], cwd=target, capture_output=True)
                    self.assertNotEqual(missing.returncode, 0)
                    helper = target / script.relative_to(ROOT)
                    helper.parent.mkdir(parents=True, exist_ok=True)
                    helper.write_bytes(script.read_bytes())
                    output = root / 'github-output'

                    def plan(trigger, pr_head):
                        output.write_text('')
                        return subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', plan_step['run']],
                                              cwd=target, capture_output=True, text=True,
                                              env={'GITHUB_SHA': trigger, 'PR_HEAD': pr_head,
                                                   'BASE_SHA': stale_base, 'GITHUB_OUTPUT': str(output)})

                    result = plan(merge, head)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(output.read_text(), 'setup=' + expected + '\n')
                    for trigger, pr_head in ((head, head), (merge, base)):
                        result = plan(trigger, pr_head)
                        self.assertNotEqual(result.returncode, 0)
                        self.assertEqual(output.read_text(), '')
