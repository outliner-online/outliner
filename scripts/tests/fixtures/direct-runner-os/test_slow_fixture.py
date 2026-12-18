"""Run from repository root with Docker Buildx (host network) and ENV dependencies."""
import http.server
import os
import shutil
import subprocess
import threading
import time
import unittest
import urllib.parse
import urllib.request


class SlowArchive(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.scheme != 'http' or url.netloc not in ('archive.ubuntu.com', 'security.ubuntu.com'):
            self.send_error(403)
            return
        if url.path.endswith('.deb'):
            time.sleep(2.5)
            self.server.delayed.add(url.path)
        try:
            source = urllib.request.urlopen(self.path, timeout=60)
        except OSError:
            self.send_error(503)
            return
        with source:
            self.send_response(source.status)
            if 'Content-Length' in source.headers:
                self.send_header('Content-Length', source.headers['Content-Length'])
            self.end_headers()
            shutil.copyfileobj(source, self.wfile)

    def log_message(self, *args):
        pass


def consume(image, **overrides):
    return subprocess.run([
        'bash', 'scripts/run-env-tests.sh', '--isolated', 'env-direct-runner-os-acquisition-5921b0ad.spec.ts',
        '--reporter=default', '--no-color',
    ], env={**os.environ, 'DIRECT_RUNNER_OS_PREBUILT_IMAGE': image,
            'DIRECT_RUNNER_OS_SCENARIOS': 'missing', **overrides},
        text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


class Fixture(unittest.TestCase):
    def test_slow_archives(self):
        proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 0), SlowArchive)
        proxy.delayed = set()
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        self.addCleanup(proxy.server_close)
        self.addCleanup(proxy.shutdown)
        tag = f'outliner-slow:{os.getpid()}'
        deadline = str(time.monotonic_ns() + 900_000_000_000)
        self.addCleanup(subprocess.run, ['docker', 'image', 'rm', tag])
        build = subprocess.run(['node', '.github/actions/bounded-buildx/index.mjs'], env={
            **os.environ, 'DIRECT_RUNNER_OS_PROVISIONING_DEADLINE_NS': deadline,
            'INPUT_CONTEXT': '.', 'INPUT_FILE': 'scripts/tests/fixtures/direct-runner-os/Dockerfile',
            'INPUT_LOAD': 'true', 'INPUT_TAGS': tag, 'INPUT_NETWORK': 'host', 'INPUT_NO-CACHE': 'true',
            'INPUT_CLEANUP-GRACE-SECONDS': '10',
            'FIXTURE_APT_PROXY': f'http://fixture:private-marker@127.0.0.1:{proxy.server_port}',
        }, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertFalse('private-marker' in build.stdout, 'proxy credentials leaked')
        self.assertEqual(build.returncode, 0, build.stdout)
        self.assertIn('fixture acquisition verified archives=', build.stdout)
        self.assertGreater(len(proxy.delayed) * 2.5, 900)

        self.check_consumer(tag, deadline)
        self.check_rejections(tag)

    def check_consumer(self, tag, deadline):
        result = consume(tag, DIRECT_RUNNER_OS_PROVISIONING_DEADLINE_NS=deadline)
        self.assertEqual(result.returncode, 0, result.stdout[-2000:])
        image_id = subprocess.check_output(['docker', 'image', 'inspect', '--format', '{{.Id}}', tag], text=True)
        self.assertIn('Fixture cache compatible ' + image_id.strip(), result.stdout)
        self.assertIn('PREPARED_INPUTS_VERIFIED', result.stdout)
        self.assertIn('PREPARED_BROWSER_EXECUTED', result.stdout)
        self.assertIn('MISSING_DEPENDENCY_CONTROL', result.stdout)
        self.assertIn('stage=verify-required-packages', result.stdout)

    # Independent runs must reach their own admission checks even when scenario
    # execution finished after the successful build and create deadline.
    def check_rejections(self, tag):
        def rejected(result, reason):
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(reason, result.stdout)
            self.assertNotIn('missing: elapsed=', result.stdout)

        rejected(consume(tag, DIRECT_RUNNER_OS_PROVISIONING_DEADLINE_NS='1'), 'provisioning deadline exceeded')
        rejected(consume(tag + '-absent'), 'Fixture cache missing')
        bad = tag + '-corrupt'
        subprocess.run(['docker', 'build', '--builder', 'default', '-t', bad, '-'], check=True, text=True,
                       input=f'FROM {tag}\nRUN echo invalid >> /prepared/packages.txt\n')
        self.addCleanup(subprocess.run, ['docker', 'image', 'rm', bad])
        rejected(consume(bad), 'Fixture cache incompatible or corrupt')
