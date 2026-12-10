"""Offline result qualification and inclusive job-clock contracts."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('summary', ROOT / 'scripts/ci/summarize-prebuilt-new5.py')
summary = importlib.util.module_from_spec(spec)
spec.loader.exec_module(summary)


class PilotSummary(unittest.TestCase):
    def test_pull_failure_without_artifacts_is_unsuccessful(self):
        jobs = {'jobs': [dict(name='prebuilt-new5-' + v, id=i, conclusion='failure',
                             started_at='2026-12-10T00:00:00Z', completed_at='2026-12-10T00:02:00Z')
                         for i, v in enumerate(('baseline', 'candidate'))]}
        with tempfile.TemporaryDirectory() as directory:
            result = summary.summarize(jobs, Path(directory), 'cold')
        self.assertFalse(result['comparable'])
        self.assertEqual(result['jobs'][1]['status'], 'unsuccessful-measurement')
        self.assertEqual(result['jobs'][1]['jobSecondsIncludingPullAndPostActions'], 120)

    def test_matched_pair_includes_pull_and_rejects_wrong_cache_or_provenance(self):
        jobs = {'jobs': []}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for i, variant in enumerate(('baseline', 'candidate')):
                jobs['jobs'].append(dict(name='prebuilt-new5-' + variant, id=i, run_id=123,
                                         run_attempt=1, head_sha='a' * 40, conclusion='success',
                                         started_at='2026-12-10T00:00:00Z', completed_at='2026-12-10T00:10:00Z'))
                path = root / f'prebuilt-new5-{variant}-123-1'
                path.mkdir()
                record = dict(variant=variant, runId='123', runAttempt='1', sourceCommit='a' * 40,
                              lockfiles={'client/package-lock.json': 'hash'}, cacheNamespace='pair-01',
                              collectionDigest='selected-tests', runtime=dict(node='v22.1.0',
                              playwrightVersion='1.65.1', browserVersion='locked', chromiumRevision='1234'),
                              firstStepObservedAt='2026-12-10T00:01:00Z',
                              actualFirstTestStartedAt='2026-12-10T00:03:00Z',
                              resultRecordedAt='2026-12-10T00:09:00Z', status='passed',
                              cacheHits=dict(PILOT_NPM_HIT='false', PILOT_TOOLS_HIT='false',
                                             PILOT_BROWSER_HIT='false' if variant == 'baseline' else ''))
                (path / 'pilot-measurement.json').write_text(json.dumps(record))
            result = summary.summarize(jobs, root, 'cold')
            self.assertTrue(result['comparable'])
            self.assertEqual(result['jobs'][1]['jobToActualFirstTestSeconds'], 180)
            self.assertEqual(result['jobs'][1]['jobToResultSeconds'], 540)
            self.assertFalse(summary.summarize(jobs, root, 'warm')['comparable'])
            jobs['jobs'][1]['head_sha'] = 'b' * 40
            with self.assertRaisesRegex(ValueError, 'provenance mismatch'):
                summary.summarize(jobs, root, 'cold')


if __name__ == '__main__':
    unittest.main()
