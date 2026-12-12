"""Complete small-page recovery through the real monitor CLI and HTTP boundary."""

import copy
import json
import unittest
from urllib.parse import parse_qs, urlsplit

from test_ci_duration_monitor import job
import test_ci_duration_monitor_http_body as http_fixture


class SmallPageMonitorTest(unittest.TestCase):
    def setUp(self):
        self.fixture = http_fixture.IncompleteBodyTest(methodName='runTest')
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        f = self.fixture
        f.github.runs[0]['run_attempt'] = 2
        f.github.jobs[(10, 2)] = []
        f.github.jobs[(10, 1)] = [job(i, 100, name=f'Tests ({i}/101)') for i in range(1, 72)]
        f.github.jobs[(10, 1)][-1] = job(71, 700, name='Tests (71/101)')
        prior = copy.deepcopy(f.github.runs[0])
        prior.update(id=9, run_attempt=1)
        f.github.runs.append(prior)
        f.github.jobs[(9, 1)] = [job(100, 700, name='Tests (71/101)')]
        f.drop_page_size, f.drop_status, f.drops_remaining = 100, 502, -1

    def reads(self):
        return [path for method, path in self.fixture.received_paths
                if method == 'GET' and path.startswith(self.fixture.drop_route)]

    def test_complete_alternate_collection_matches_control_and_publishes_once(self):
        f = self.fixture
        f.drops_remaining = 0
        self.assertEqual(f.run_cli(publish=False, output='control')[0], 0)
        control = json.loads((f.root / 'control/report.json').read_text())
        f.received_paths.clear()
        f.drops_remaining = -1
        self.assertEqual(f.run_cli()[0], 0)
        self.assertEqual(self.reads(), [f.drop_route + '?per_page=100&page=1'] * 3 +
                         [f.drop_route + f'?per_page=25&page={page}' for page in (1, 2, 3)])
        report = json.loads((f.root / 'output/report.json').read_text())
        for field in ('observations', 'admission', 'admission_summary', 'workflow_totals'):
            self.assertEqual(report[field], control[field])
        self.assertEqual(report['admission_summary']['qualifying_candidates'], 2)
        self.assertEqual([path for _, path, _ in f.github.mutations],
                         ['issues', 'issues/1/comments', 'issues/1/labels'])

    def test_incomplete_body_can_recover_the_same_historical_attempt(self):
        f = self.fixture
        f.drop_status = None
        f.empty_body = True
        self.assertEqual(f.run_cli()[0], 0)
        self.assertEqual(len(self.reads()), 6)
        self.assertEqual(f.truncated, 3)

    def test_invalid_alternate_pages_cannot_publish_partial_evidence(self):
        for failure in ('missing', 'total', 'duplicate', 'run', 'attempt'):
            with self.subTest(failure=failure):
                f = self.fixture
                f.received_paths.clear()
                def transform(path, data):
                    query = parse_qs(urlsplit(path).query)
                    if path.startswith(f.drop_route) and query.get('per_page') == ['25'] and query.get('page') == ['3']:
                        if failure == 'missing':
                            data['jobs'] = []
                        elif failure == 'total':
                            data['total_count'] += 1
                        elif failure == 'duplicate':
                            data['jobs'][-1]['id'] = 1
                        else:
                            data['jobs'][-1]['run_id' if failure == 'run' else 'run_attempt'] = 999
                    return data
                f.transform_response_for_path = transform
                output = 'failed-' + failure
                self.assertEqual(f.run_cli(output=output)[0], 1)
                f.assert_no_success(output)
                self.assertEqual(len(self.reads()), 6)
                self.assertEqual(json.loads((f.root / output / 'scan-progress.json').read_text())['state'], 'failed')

    def test_denied_initial_read_never_attempts_alternate_pages(self):
        for status in (401, 403, 429):
            with self.subTest(status=status):
                f = self.fixture
                f.drop_status = status
                f.received_paths.clear()
                output = f'denied-{status}'
                self.assertEqual(f.run_cli(output=output)[0], 1)
                f.assert_no_success(output)
                self.assertEqual(self.reads(), [f.drop_route + '?per_page=100&page=1'])

    def test_exhausted_original_deadline_does_not_start_alternate_collection(self):
        f = self.fixture
        clock = [0.0]
        f.on_drop = lambda: clock.__setitem__(0, 719.5)
        self.assertEqual(f.run_cli(clock=clock)[0], 1)
        f.assert_no_success('output')
        self.assertEqual(len(self.reads()), 1)
