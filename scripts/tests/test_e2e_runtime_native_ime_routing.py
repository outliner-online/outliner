"""Run the workflow's Bash mode selection and required check without GHCR or Docker."""
import io
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_daily_e2e_runtime import r
from test_e2e_runtime_producer import workflow


class NativeImeRouting(unittest.TestCase):
    def setUp(self):
        self.jobs = workflow('native-ime-regression.yml')['jobs']

    def shell_step(self, step, **env):
        return subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', step['run']],
                              env=dict(os.environ, **env), capture_output=True, text=True)

    def test_preview_and_cutover_use_the_same_ordinary_pr_event(self):
        selector = self.jobs['select-ubuntu-revision']
        mode_step = next(step for step in selector['steps'] if step.get('id') == 'mode')
        revision_step = next(step for step in selector['steps'] if step.get('id') == 'revision')
        sha, merge = 'a' * 40, 'b' * 40
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'github-output'
            for fork in (False, True):
                for enabled, preview, mode in (('', '', 'direct'), ('', 'true', 'preview'),
                                               ('true', '', 'image'), ('true', 'true', 'image-preview')):
                    with self.subTest(fork=fork, mode=mode):
                        output.write_text('')
                        env = dict(GITHUB_OUTPUT=str(output), EVENT='pull_request', GITHUB_REPOSITORY=r.REPO,
                                   HEAD_REPOSITORY='contributor/outliner' if fork else r.REPO,
                                   HEAD_FORK=str(fork).lower(), EXPECTED_HEAD=sha, PR_HEAD=sha, GITHUB_SHA=merge)
                        revision = self.shell_step(revision_step, **env)
                        self.assertEqual(revision.returncode, 0, revision.stderr)
                        selected = self.shell_step(mode_step, **env, REQUESTED_MODE='', IMAGE_ENABLED=enabled,
                                                   IMAGE_PR_PREVIEW=preview)
                        self.assertEqual(selected.returncode, 0, selected.stderr)
                        self.assertEqual(output.read_text(), f'ref={merge if fork else sha}\nmode={mode}\n')

    def test_required_check_needs_real_selected_lane_success(self):
        job = self.jobs['ubuntu-firefox-fcitx5']
        self.assertIn('always()', job['if'])
        self.assertEqual(set(job['needs']), {'select-ubuntu-revision', 'resolve-native-ime',
                                            'ubuntu-firefox-fcitx5-direct', 'ubuntu-firefox-fcitx5-image',
                                            'resolve-native-ime-preview', 'ubuntu-firefox-fcitx5-preview'})
        for mode, direct, resolver, image, preview_resolver, preview, expected in (
            ('', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped', 1),
            ('direct', 'success', 'skipped', 'skipped', 'skipped', 'skipped', 0),
            ('direct', 'failure', 'skipped', 'skipped', 'skipped', 'skipped', 1),
            ('preview', 'success', 'skipped', 'skipped', 'failure', 'skipped', 0),
            ('preview', 'failure', 'skipped', 'skipped', 'success', 'success', 1),
            ('image', 'skipped', 'failure', 'skipped', 'skipped', 'skipped', 1),
            ('image', 'skipped', 'success', 'failure', 'skipped', 'skipped', 1),
            ('image', 'skipped', 'success', 'success', 'skipped', 'skipped', 0),
            ('image-preview', 'skipped', 'success', 'success', 'failure', 'skipped', 0),
            ('image-preview', 'skipped', 'success', 'success', 'success', 'failure', 0),
            ('image-preview', 'skipped', 'success', 'failure', 'success', 'success', 1),
            ('compare', 'success', 'skipped', 'skipped', 'success', 'failure', 1),
            ('compare', 'success', 'skipped', 'skipped', 'success', 'success', 0),
        ):
            with self.subTest(mode=mode, direct=direct, image=image, preview=preview):
                result = self.shell_step(job['steps'][0], MODE=mode, DIRECT_RESULT=direct,
                                         RESOLVER_RESULT=resolver, IMAGE_RESULT=image,
                                         PREVIEW_RESOLVER_RESULT=preview_resolver, PREVIEW_RESULT=preview)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

    def test_registry_code_and_pull_destination_are_fixed_before_credentials(self):
        resolver = self.jobs['resolve-native-ime']
        image = self.jobs['ubuntu-firefox-fcitx5-image']
        direct = self.jobs['ubuntu-firefox-fcitx5-direct']
        self.assertEqual(resolver['steps'][0]['with'], dict(repository=r.REPO, ref='refs/heads/main', **{
            'persist-credentials': False,
        }))
        self.assertEqual(resolver['steps'][1]['env'], {'GH_TOKEN': '${{ github.token }}'})
        self.assertEqual(resolver['env']['REQUIRE_QUALIFIED'], 'true')
        preview = self.jobs['resolve-native-ime-preview']
        self.assertEqual(preview['steps'], resolver['steps'])
        self.assertEqual(preview['env']['REQUIRE_QUALIFIED'], 'false')
        self.assertIn('args=(resolve --native-ime)', resolver['steps'][1]['run'])
        self.assertIn('if [[ "$REQUIRE_QUALIFIED" == true ]]; then args+=(--require-qualified); fi', resolver['steps'][1]['run'])
        self.assertIn('python3 -I scripts/ci/e2e-runtime-registry.py "${args[@]}"', resolver['steps'][1]['run'])
        self.assertNotIn('image', resolver['outputs'])
        for job in (resolver, preview):
            self.assertEqual(job['permissions'], {'contents': 'read', 'packages': 'read', 'actions': 'read'})
        self.assertEqual(image['permissions'], {'contents': 'read', 'packages': 'read'})
        preview_job = self.jobs['ubuntu-firefox-fcitx5-preview']
        self.assertEqual(preview_job['needs'], ['select-ubuntu-revision', 'resolve-native-ime-preview'])
        self.assertEqual(preview_job['container']['image'],
                         r.IMAGE + '@${{ needs.resolve-native-ime-preview.outputs.digest }}')
        self.assertNotIn('permissions', direct)
        self.assertNotIn('GH_TOKEN', image['env'])
        self.assertEqual(image['steps'][0]['with']['persist-credentials'], False)
        self.assertEqual(image['container']['image'], r.IMAGE + '@${{ needs.resolve-native-ime.outputs.digest }}')
        self.assertEqual(image['container']['credentials']['password'], '${{ github.token }}')
        self.assertIn('image-preview', resolver['if'])
        self.assertIn('image-preview', preview['if'])
        self.assertIn('preview', direct['if'])
        self.assertEqual(image['needs'], ['select-ubuntu-revision', 'resolve-native-ime'])

    def test_digest_output_rejects_cross_registry_tag_or_multiline_injection(self):
        digest = 'sha256:' + 'd' * 64
        verified = dict(runtime='native-ime', bootstrap=False, image=r.IMAGE + '@' + digest)
        output = io.StringIO()
        r.write_resolution(verified, output, native_ime=True)
        self.assertEqual(output.getvalue().splitlines()[0], 'digest=' + digest)
        self.assertNotIn('\nimage=', output.getvalue())
        for reference in (digest, 'other.example/outliner@' + digest, r.IMAGE + ':native-ime-runtime-good-v1',
                          r.IMAGE + '@' + digest + '\nimage=other.example/outliner',
                          r.IMAGE + '@' + digest.upper()):
            with self.subTest(reference=reference), self.assertRaises(r.ProtocolError):
                r.write_resolution(dict(verified, image=reference), io.StringIO(), native_ime=True)
