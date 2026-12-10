"""Read actual Linux evidence and strict IPv4/IPv6 table fixtures, without sockets."""
import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('listeners', ROOT / 'scripts/ci/assert-no-legacy-listeners.py')
listeners = importlib.util.module_from_spec(spec)
spec.loader.exec_module(listeners)


def table(ipv6=False, port=None, state='0A'):
    header = 'sl local_address ' + ('remote_address' if ipv6 else 'rem_address')
    header += ' st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n'
    if port is not None:
        address = '0' * (32 if ipv6 else 8)
        header += f'0: {address}:{port:04X} {address}:0000 {state} 00000000:00000000 00:00000000 00000000 1000 0 123 1\n'
    return header


class ListenerEvidence(unittest.TestCase):
    def test_listener_on_every_legacy_port_in_either_address_family(self):
        for ipv6 in [False, True]:
            for port in [7072, 7082, 7092]:
                with self.subTest(ipv6=ipv6, port=port):
                    self.assertEqual(listeners.parse_table(table(ipv6, port), ipv6), {port})
        self.assertEqual(listeners.parse_table(table(port=7092, state='01')), set())
        self.assertEqual(listeners.parse_table(table()), set())
        self.assertEqual(listeners.parse_table(table(True), True), set())

    def test_actual_inspection_requires_readable_complete_evidence_for_both_families(self):
        with tempfile.TemporaryDirectory() as directory:
            tcp, tcp6 = Path(directory) / 'tcp', Path(directory) / 'tcp6'
            tcp.write_text(table())
            tcp6.write_text(table(True))
            self.assertEqual(listeners.inspect(tcp, tcp6), set())
            tcp.write_text(table(port=8080))
            self.assertEqual(listeners.inspect(tcp, tcp6), set())
            tcp6.write_text(table(True, 7092))
            self.assertEqual(listeners.inspect(tcp, tcp6), {7092})
            tcp6.unlink()
            with self.assertRaises(OSError):
                listeners.inspect(tcp, tcp6)
            with self.assertRaises(OSError):
                listeners.inspect(tcp, Path(directory))
            for invalid in ['', 'not a header', table(True) + 'broken\n', table(True) + 'é\n',
                            table(True, 7092).replace('0A', 'XX'),
                            table(True, 7092).replace(':1BB4', ':ZZZZ'),
                            table(True, 7092).replace('1000 0 123', 'uid timeout inode')]:
                tcp6.write_text(invalid)
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    listeners.inspect(tcp, tcp6)

    def test_live_proc_inspection_and_whole_guard_without_ss(self):
        # Linux /proc is read-only. No listener is created or networking bypassed.
        expected = 1 if listeners.inspect() else 0
        proc = subprocess.run(['python3', str(ROOT / 'scripts/ci/assert-no-legacy-listeners.py')], capture_output=True)
        self.assertEqual(proc.returncode, expected)
        with tempfile.TemporaryDirectory() as directory:
            # Link real installed tools, omitting ss. No command implementations
            # are replaced: ps detection and Python inspection run as shipped.
            for name in ['bash', 'ps', 'awk', 'python3', 'dirname']:
                Path(directory, name).symlink_to(shutil.which(name))
            import os
            result = subprocess.run(['/bin/bash', str(ROOT / 'scripts/ci/assert-no-tinylicious.sh')],
                env=dict(os.environ, PATH=directory), capture_output=True, text=True)
            self.assertEqual(result.returncode, expected, result.stderr)

    def test_daily_image_checks_ss_and_all_yjs_invocations_use_shared_guard(self):
        docker = (ROOT / '.github/container/Dockerfile.e2e-runtime').read_text()
        self.assertIn('iproute2', docker)
        self.assertIn('command -v ss && ss -H -ltn', docker)
        probe = (ROOT / 'scripts/ci/probe-e2e-runtime.cjs').read_text()
        self.assertIn('spawnSync("ss", ["-H", "-ltn"]', probe)
        import yaml
        job = yaml.safe_load((ROOT / '.github/workflows/ci-test-e2e.yml').read_text())['jobs']['e2e-test']
        guard = next(s['run'] for s in job['steps'] if s['name'] == 'Verify retry-free Yjs offline synchronization without Tinylicious')
        self.assertIn('bash scripts/ci/assert-no-tinylicious.sh', guard)
        self.assertGreaterEqual(guard.count('assert_no_tinylicious'), 4)  # definition, before, during, after


if __name__ == '__main__':
    unittest.main()
