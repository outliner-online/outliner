"""Offline regression checks for reviewed, digest-specific Native IME cutover."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from test_daily_e2e_runtime import ROOT, r


def qualification():
    return dict(schema=2, image=r.IMAGE + '@sha256:' + 'a' * 64, pointerDigest='sha256:' + 'b' * 64,
                runs=dict(compare='100-1', sameRepositoryPr='101-1', forkPr='102-2'), verification='111-1')


class Qualification(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'reviewed.json'

    def read(self, value):
        self.path.write_text(json.dumps(value))
        return r.read_ime_qualification(self.path)

    def test_requires_run_references_instead_of_declarations(self):
        approved = qualification()
        self.assertEqual(self.read(approved), approved)
        for lane, run in (('compare', '0-0'), ('forkPr', '101-2'), ('sameRepositoryPr', '111-1')):
            invalid = copy.deepcopy(approved)
            invalid['runs'][lane] = run
            with self.subTest(lane=lane, run=run), self.assertRaises(r.ProtocolError):
                self.read(invalid)
        for lane in approved['runs']:
            invalid = copy.deepcopy(approved)
            del invalid['runs'][lane]
            with self.subTest(lane=lane), self.assertRaises(r.ProtocolError):
                self.read(invalid)
        with self.assertRaises(r.ProtocolError):
            self.read(dict(approved, ok=True))
    def test_empty_reviewed_record_fails_before_authentication(self):
        working_dir = self.path.parent
        record = working_dir / '.github/container/native-ime-qualification.json'
        record.parent.mkdir(parents=True)
        record.write_text('null\n')
        result = subprocess.run(
            [sys.executable, '-IB', str(ROOT / 'scripts/ci/e2e-runtime-registry.py'),
             'resolve', '--native-ime', '--require-qualified'],
            cwd=working_dir, env={}, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('No reviewed Native IME qualification for cutover', result.stderr)
