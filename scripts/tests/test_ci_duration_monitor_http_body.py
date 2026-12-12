"""Real truncated HTTP bodies at the monitor's existing REST/CLI boundary."""

import copy
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

from scripts import ci_duration_monitor as monitor
from scripts.ci_duration_github import GitHubClient
from test_ci_duration_monitor import GitHub, NOW, REPOSITORY, job


class IncompleteBodyTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.config = self.root / 'monitor.json'
        self.config.write_text(json.dumps({'workflows': [{
            'path': '.github/workflows/ci.yml',
            'families': [{
                'key': 'tests', 'name': 'Tests', 'job_pattern': r'Tests \(\d+/\d+\)',
                'test_step_pattern': '^Run tests$', 'measurement': 'test-step',
                'source_paths': ['.github/workflows/ci.yml', 'scripts/test.sh'],
                'guidance': 'Preserve complete selection and native failure propagation.',
            }],
        }]}))
        self.github = GitHub()
        self.drop_method = 'GET'
        self.drop_route = 'actions/runs/10/attempts/1/jobs'
        self.drops_remaining = 1
        self.drop_page = 1
        self.drop_status = None
        self.drop_page_size = None
        self.truncated = 0
        self.empty_body = False
        self.received = []
        self.received_paths = []
        self.on_drop = lambda: None
        self.transform_response = lambda route, page, data: data
        self.transform_response_for_path = lambda path, data: data
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.respond()

            def do_POST(self):
                self.respond()

            def respond(self):
                prefix = '/repos/' + REPOSITORY
                if self.path != prefix and not self.path.startswith(prefix + '/'):
                    self.send_error(404)
                    return
                path = self.path[len(prefix):].lstrip('/')
                route = urlsplit(path).path
                page = int(parse_qs(urlsplit(path).query).get('page', ['1'])[0])
                body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
                fixture.received.append((self.command, route))
                fixture.received_paths.append((self.command, path))
                # The isolated API commits POSTs before a response can be lost.
                result = fixture.github.request(self.command, path, json.loads(body) if body else None)
                data = fixture.transform_response(route, page, result.data)
                encoded = json.dumps(fixture.transform_response_for_path(path, data)).encode()
                drop = (self.command == fixture.drop_method and route == fixture.drop_route
                        and page == fixture.drop_page and fixture.drops_remaining != 0
                        and (fixture.drop_page_size is None or str(fixture.drop_page_size) == parse_qs(urlsplit(path).query).get("per_page", ["100"])[0]))
                if drop:
                    if fixture.drops_remaining > 0:
                        fixture.drops_remaining -= 1
                    fixture.truncated += 1
                    fixture.on_drop()
                self.send_response(fixture.drop_status if drop and fixture.drop_status is not None else result.status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(encoded)))
                self.send_header('Connection', 'close')
                self.end_headers()
                # Closing a genuine short body raises http.client.IncompleteRead
                # inside GitHubClient.response.read(), before JSON decoding.
                short_body = b'' if fixture.empty_body else encoded[:max(1, len(encoded) // 2)]
                self.wfile.write(short_body if drop and fixture.drop_status is None else encoded)
                self.wfile.flush()
                self.close_connection = True

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)
        self.client = GitHubClient('isolated-fixture-token', REPOSITORY, f'http://127.0.0.1:{self.server.server_port}')

    def stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def run_cli(self, *, publish=True, output='output', clock=None):
        args = ['--repository', REPOSITORY, '--config', str(self.config),
                '--output-dir', str(self.root / output)]
        if publish:
            args.append('--publish')
        sleep = Mock(side_effect=(lambda seconds: clock.__setitem__(0, clock[0] + seconds))
                     if clock is not None else None)
        fake_time = SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep) if clock is not None else None
        with ExitStack() as stack:
            stack.enter_context(patch.dict('os.environ', {
                'GITHUB_TOKEN': 'isolated-fixture-token',
                'GITHUB_STEP_SUMMARY': str(self.root / 'summary.md'),
            }))
            stack.enter_context(patch.object(monitor, 'logger'))
            if fake_time is None:
                stack.enter_context(patch.object(monitor.time, 'sleep', sleep))
            else:
                stack.enter_context(patch.object(monitor, 'time', fake_time))
                stack.enter_context(patch('scripts.ci_duration_github.time', fake_time))
            code = monitor.main(args, client_factory=lambda _token, _repo: self.client, now=NOW)
        return code, sleep.call_args_list

    def test_transient_incomplete_get_body_recovers_then_reconciles_once(self):
        self.empty_body = True  # Match the natural schedule's zero-byte response.
        self.drops_remaining = 0
        control_code, _ = self.run_cli(publish=False, output='control')
        self.assertEqual(control_code, 0)
        control = json.loads((self.root / 'control/report.json').read_text())
        self.received.clear()
        self.drops_remaining = 1
        code, delays = self.run_cli()
        self.assertEqual(code, 0)
        self.assertEqual(self.received.count(('GET', self.drop_route)), 2)
        self.assertEqual(self.truncated, 1)
        self.assertEqual([args.args for args in delays], [(1,)])
        self.assertEqual([path for _, path, _ in self.github.mutations],
                         ['issues', 'issues/1/comments', 'issues/1/labels'])
        report = json.loads((self.root / 'output/report.json').read_text())
        self.assertEqual(report['admission_summary']['qualifying_candidates'], 1)
        self.assertEqual(report['admission'], control['admission'])
        self.assertEqual(report['observations'], control['observations'])
        self.assertEqual(len(self.github.issues), 1)

    def test_transient_gateway_on_later_jobs_page_retries_that_exact_page(self):
        self.github.jobs[(10, 1)] = [job(number, 100, name=f'Tests ({number}/101)')
                                     for number in range(1, 102)]
        self.github.jobs[(10, 1)][-1] = job(101, 700, name='Tests (101/101)')
        self.drop_page = 2
        self.drop_status = 503
        code, delays = self.run_cli()
        self.assertEqual(code, 0)
        jobs_reads = [path for method, path in self.received
                      if method == 'GET' and path == self.drop_route]
        self.assertEqual(len(jobs_reads), 3)  # page 1 once and page 2 twice
        self.assertEqual([args.args for args in delays], [(1,)])
        report = json.loads((self.root / 'output/report.json').read_text())
        samples = report['observations'][0]['samples']
        self.assertEqual(len(samples), 101)
        self.assertEqual(len({sample['job_id'] for sample in samples}), 101)
        self.assertEqual([path for _, path, _ in self.github.mutations],
                         ['issues', 'issues/1/comments', 'issues/1/labels'])

    def historical_attempt(self):
        self.github.runs[0]['run_attempt'] = 2
        self.github.jobs[(10, 2)] = []
        self.github.jobs[(10, 1)] = [job(number, 100, name=f'Tests ({number}/101)')
                                     for number in range(1, 102)]
        self.github.jobs[(10, 1)][-1] = job(101, 700, name='Tests (101/101)')

    def assert_no_success(self, output):
        self.assertEqual(self.github.mutations, [])
        self.assertNotIn(('GET', 'issues'), self.received)
        for name in ('report.json', 'summary.md'):
            self.assertFalse((self.root / output / name).exists())
        self.assertFalse((self.root / 'summary.md').exists())

    def test_recovered_historical_page_without_optional_attempt_matches_complete_read(self):
        self.historical_attempt()
        self.drops_remaining = 0
        control_code, _ = self.run_cli(publish=False, output='control')
        self.assertEqual(control_code, 0)
        control = json.loads((self.root / 'control/report.json').read_text())
        self.assertEqual(self.github.mutations, [])
        self.received.clear()
        self.received_paths.clear()
        self.drops_remaining, self.drop_page = 1, 2

        def omit_attempt(route, page, data):
            if route == self.drop_route:
                for row in data['jobs']:
                    del row['run_attempt']
            return data

        self.transform_response = omit_attempt
        code, delays = self.run_cli()
        self.assertEqual(code, 0)
        self.assertEqual([args.args for args in delays], [(1,)])
        paths = [path for method, path in self.received_paths if method == 'GET']
        metadata = 'actions/runs/10/attempts/1'
        first_page = metadata + '/jobs?per_page=100&page=1'
        second_page = metadata + '/jobs?per_page=100&page=2'
        self.assertLess(paths.index(metadata), paths.index(first_page))
        self.assertEqual(paths.count(metadata), 1)
        self.assertEqual(paths.count(first_page), 1)
        self.assertEqual(paths.count(second_page), 2)
        self.assertEqual(self.truncated, 1)
        report = json.loads((self.root / 'output/report.json').read_text())
        for field in ('observations', 'admission', 'admission_summary', 'workflow_totals'):
            self.assertEqual(report[field], control[field])
        samples = report['observations'][0]['samples']
        self.assertEqual(len(samples), 101)
        self.assertEqual({sample['attempt'] for sample in samples}, {1})
        self.assertEqual({sample['run_id'] for sample in samples}, {10})
        self.assertEqual({sample['job_id'] for sample in samples}, set(range(1, 102)))
        self.assertEqual([path for _, path, _ in self.github.mutations],
                         ['issues', 'issues/1/comments', 'issues/1/labels'])

    def test_invalid_historical_metadata_with_omitted_row_attempt_fails_closed(self):
        self.historical_attempt()
        self.drops_remaining = 0
        metadata = 'actions/runs/10/attempts/1'
        for field in ('id', 'run_attempt'):
            for value in ('missing', None, True, False, 0, -1, '1', 1.0, 99):
                with self.subTest(field=field, value=value):
                    def invalid_metadata(route, page, data):
                        if route == metadata:
                            if value == 'missing':
                                data.pop(field)
                            else:
                                data[field] = value
                        elif route.endswith('/jobs'):
                            for row in data['jobs']:
                                row.pop('run_attempt', None)
                        return data

                    self.transform_response = invalid_metadata
                    self.received.clear()
                    output = f'invalid-metadata-{field}-{value}'
                    code, delays = self.run_cli(output=output)
                    self.assertEqual(code, 1)
                    self.assertEqual(delays, [])
                    self.assertNotIn(('GET', metadata + '/jobs'), self.received)
                    self.assert_no_success(output)

    def test_invalid_recovered_rows_and_incomplete_collection_fail_closed(self):
        self.historical_attempt()
        cases = [(field, value) for field in ('id', 'run_id', 'run_attempt')
                 for value in ('missing', None, True, False, 0, -1, '1', 1.0, 99)]
        # Omission is valid only for run_attempt; a different positive job ID
        # is valid unless it duplicates a job from the earlier page.
        cases.remove(('run_attempt', 'missing'))
        cases.remove(('id', 99))
        cases += [('duplicate', None), ('incomplete', None)]
        for index, (field, value) in enumerate(cases):
            with self.subTest(field=field, value=value):
                self.received.clear()
                self.drops_remaining, self.drop_page = 1, 2

                def invalid_rows(route, page, data):
                    if route == self.drop_route:
                        for row in data['jobs']:
                            row.pop('run_attempt', None)
                        if page == 2:
                            if field == 'incomplete':
                                data['jobs'] = []
                            elif field == 'duplicate':
                                data['jobs'][0]['id'] = 100
                            elif value == 'missing':
                                data['jobs'][0].pop(field, None)
                            else:
                                data['jobs'][0][field] = value
                    return data

                self.transform_response = invalid_rows
                output = f'invalid-rows-{index}'
                code, delays = self.run_cli(output=output)
                self.assertEqual(code, 1)
                self.assertEqual([args.args for args in delays], [(1,)])
                self.assert_no_success(output)

    def test_exhausted_get_body_reads_fail_closed_after_prior_eligible_data(self):
        # A complete eligible first run must not be reconciled if the next
        # attempt's collection is unavailable. No partial aggregate is emitted.
        run = copy.deepcopy(self.github.runs[0])
        run['id'] = 11
        self.github.runs.append(run)
        self.github.jobs[(11, 1)] = [job(2, 700)]
        self.drop_route = 'actions/runs/11/attempts/1/jobs'
        self.drops_remaining = -1
        code, delays = self.run_cli()
        self.assertEqual(code, 1)
        self.assertEqual(self.received.count(('GET', 'actions/runs/10/attempts/1/jobs')), 1)
        self.assertEqual(self.received.count(('GET', self.drop_route)), 6)
        self.assertEqual(self.truncated, 6)
        self.assertEqual([args.args for args in delays], [(1,), (2,), (1,), (2,)])
        self.assertEqual(self.github.mutations, [])
        self.assertNotIn(('GET', 'issues'), self.received)
        self.assertFalse((self.root / 'output/report.json').exists())
        self.assertFalse((self.root / 'output/summary.md').exists())
        self.assertFalse((self.root / 'summary.md').exists())

    def test_exhausted_gateway_on_later_jobs_page_fails_closed(self):
        # Run 10 is independently eligible, but run 11's required second page
        # remains unavailable through the bounded retry policy.
        run = copy.deepcopy(self.github.runs[0])
        run['id'] = 11
        self.github.runs.append(run)
        self.github.jobs[(11, 1)] = [job(number, 100, name=f'Tests ({number}/101)')
                                     for number in range(1, 102)]
        self.drop_route = 'actions/runs/11/attempts/1/jobs'
        self.drop_page = 2
        self.drop_status = 503
        self.drops_remaining = -1
        code, delays = self.run_cli()
        self.assertEqual(code, 1)
        self.assertEqual([args.args for args in delays], [(1,), (2,), (1,), (2,)])
        paths = [path for method, path in self.received_paths if method == 'GET']
        self.assertEqual(paths.count('actions/runs/10/attempts/1/jobs?per_page=100&page=1'), 1)
        self.assertEqual(paths.count('actions/runs/11/attempts/1/jobs?per_page=100&page=1'), 1)
        self.assertEqual(paths.count('actions/runs/11/attempts/1/jobs?per_page=100&page=2'), 3)
        self.assertEqual(paths.count('actions/runs/11/attempts/1/jobs?per_page=25&page=1'), 1)
        self.assertEqual(paths.count('actions/runs/11/attempts/1/jobs?per_page=25&page=2'), 3)
        self.assertEqual(self.github.mutations, [])
        self.assertNotIn(('GET', 'issues'), self.received)
        self.assertFalse((self.root / 'output/report.json').exists())
        self.assertFalse((self.root / 'output/summary.md').exists())
        self.assertFalse((self.root / 'summary.md').exists())

    def test_retry_delay_cannot_extend_required_read_budget(self):
        clock = [0.0]
        self.drop_status = 503
        self.on_drop = lambda: clock.__setitem__(0, 719.5)
        code, delays = self.run_cli(clock=clock)
        self.assertEqual(code, 1)
        self.assertEqual(delays, [])
        self.assertEqual(clock[0], 719.5)
        self.assertEqual(
            [path for method, path in self.received_paths
             if method == 'GET' and path.startswith(self.drop_route)],
            ['actions/runs/10/attempts/1/jobs?per_page=100&page=1'],
        )
        self.assertEqual(self.github.mutations, [])
        self.assertNotIn(('GET', 'issues'), self.received)
        self.assertFalse((self.root / 'output/report.json').exists())
        self.assertFalse((self.root / 'output/summary.md').exists())
        self.assertFalse((self.root / 'summary.md').exists())

    def test_duplicate_job_id_across_pages_fails_closed(self):
        jobs = [job(number, 100, name=f'Tests ({number}/101)') for number in range(1, 101)]
        jobs[0] = job(1, 700, name='Tests (1/101)')
        jobs.append(job(100, 100, name='Tests (101/101)'))
        self.github.jobs[(10, 1)] = jobs
        self.drops_remaining = 0
        code, delays = self.run_cli()
        self.assertEqual(code, 1)
        self.assertEqual(delays, [])
        paths = [path for method, path in self.received_paths if method == 'GET']
        self.assertEqual(paths.count('actions/runs/10/attempts/1/jobs?per_page=100&page=1'), 1)
        self.assertEqual(paths.count('actions/runs/10/attempts/1/jobs?per_page=100&page=2'), 1)
        self.assertEqual(self.github.mutations, [])
        self.assertNotIn(('GET', 'issues'), self.received)
        self.assertFalse((self.root / 'output/report.json').exists())
        self.assertFalse((self.root / 'output/summary.md').exists())
        self.assertFalse((self.root / 'summary.md').exists())

    def test_incomplete_post_response_is_not_retried_after_acceptance(self):
        self.drop_method, self.drop_route, self.drops_remaining = 'POST', 'issues', -1
        code, delays = self.run_cli()
        self.assertEqual(code, 1)
        self.assertEqual(self.received.count(('POST', 'issues')), 1)
        self.assertEqual(self.truncated, 1)
        self.assertEqual(delays, [])
        self.assertEqual([path for _, path, _ in self.github.mutations], ['issues'])
        self.assertEqual(len(self.github.issues), 1)
        self.assertEqual(self.github.comments, {})
        self.assertFalse((self.root / 'output/report.json').exists())

    def test_mismatched_job_identity_after_prior_eligible_run_fails_closed(self):
        run = copy.deepcopy(self.github.runs[0])
        run['id'] = 11
        self.github.runs.append(run)
        mismatched = job(2, 700)
        mismatched['run_id'] = 99
        self.github.jobs[(11, 1)] = [mismatched]
        self.drops_remaining = 0
        code, delays = self.run_cli()
        self.assertEqual(code, 1)
        self.assertEqual(delays, [])
        self.assertEqual(self.github.mutations, [])
        self.assertNotIn(('GET', 'issues'), self.received)
        self.assertFalse((self.root / 'output/report.json').exists())
        self.assertFalse((self.root / 'summary.md').exists())


if __name__ == '__main__':
    unittest.main()
