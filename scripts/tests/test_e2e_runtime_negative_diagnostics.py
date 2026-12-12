"""Real child-exit/diagnostic controls; fixture messages are not native admission proof."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('negative_control', ROOT / 'scripts/ci/verify-runtime-negative-admission.py')
control = importlib.util.module_from_spec(spec)
spec.loader.exec_module(control)


class RefusalDiagnostic(unittest.TestCase):
    def invoke(self, code, stdout, stderr, observations):
        script = 'import sys;sys.stdout.write(sys.argv[1]);sys.stderr.write(sys.argv[2]);sys.exit(int(sys.argv[3]))'
        return control.checked_command('negative-proof', [sys.executable, '-c', script, stdout, stderr, str(code)],
            env=os.environ, observations=observations, expected=1,
            diagnostic=('', 'E2E runtime registry operation failed: Native consumer proof identity mismatch\n'))

    def test_exact_proof_refusal_is_retained_and_accepted(self):
        rows = []
        expected = 'E2E runtime registry operation failed: Native consumer proof identity mismatch\n'
        self.assertEqual(self.invoke(1, '', expected, rows), 1)
        self.assertEqual(rows[0]['diagnostic'], {'stdout': '', 'stderr': expected})

    def test_same_exit_from_auth_network_missing_file_and_other_faults_is_inconclusive(self):
        for category in ['GHCR authentication failed', 'Registry read failed (HTTP 503)', 'URLError',
                         'FileNotFoundError', 'Missing native admission receipt']:
            rows = []
            stderr = 'E2E runtime registry operation failed: ' + category + '\n'
            with self.subTest(category=category), self.assertRaises(ValueError):
                self.invoke(1, '', stderr, rows)
            self.assertEqual(rows[0]['diagnostic']['stderr'], stderr)

    def test_wrong_exit_or_unbounded_untrusted_output_is_never_accepted(self):
        refusal = 'E2E runtime registry operation failed: Native consumer proof identity mismatch\n'
        for code, stdout, stderr in [(0, '', refusal), (1, 'untrusted service bytes', refusal),
                                     (1, '', 'x' * 2048)]:
            rows = []
            with self.subTest(code=code, stdout=stdout), self.assertRaises(ValueError):
                self.invoke(code, stdout, stderr, rows)
            if stdout or len(stderr) > 1024:
                self.assertEqual(rows[0]['diagnostic']['category'], 'unexpected_or_oversized')
                self.assertNotIn('stderr', rows[0]['diagnostic'])

    def test_missing_native_receipt_has_a_specific_local_loading_category(self):
        with tempfile.TemporaryDirectory() as directory:
            missing = Path(directory) / 'absent-native-receipt.json'
            with self.assertRaisesRegex(ValueError, '^Missing native admission receipt$'):
                control.registry.native_receipts([missing])
