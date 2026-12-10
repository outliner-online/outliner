"""Offline before/after emulator file observations; no Firebase or network."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('startup', ROOT / 'scripts/ci/prebuilt-new5-startup.py')
startup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(startup)


class StartupObservation(unittest.TestCase):
    def test_effective_home_markers_and_interval_without_logs_or_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            previous, old_env = Path.cwd(), os.environ.copy()
            try:
                os.chdir(directory)
                os.environ['HOME'] = directory
                os.environ.pop('FIREBASE_EMULATORS_PATH', None)
                startup.observe('before')
                cache = Path(directory) / '.cache/firebase/emulators'
                cache.mkdir(parents=True)
                (cache / 'cloud-firestore-emulator-v1.0.jar').write_bytes(b'fixture')
                (cache / 'cloud-storage-rules-runtime-v1.0.jar').write_bytes(b'fixture-storage')
                (cache / 'secret-file').write_text('never-retain-this')
                startup.observe('after')
                output = startup.OUTPUT.read_text()
                value = json.loads(output)
                self.assertFalse(value['before']['directoryPresent'])
                self.assertTrue(value['after']['scanComplete'])
                self.assertEqual(value['after']['files'], dict(
                    firestore=dict(count=1, bytes=7), storage=dict(count=1, bytes=15)))
                self.assertGreaterEqual(value['startupIntervalSeconds'], 0)
                self.assertNotIn('startupMonotonicStart', value)
                self.assertNotIn(directory, output)
                self.assertNotIn('never-retain-this', output)
                # Observe a configured empty cache; do not infer that HOME's files apply.
                override = Path(directory) / 'configured-cache'
                override.mkdir()
                os.environ['FIREBASE_EMULATORS_PATH'] = str(override)
                self.assertEqual(startup.snapshot()['cacheSource'], 'FIREBASE_EMULATORS_PATH')
                self.assertEqual(startup.snapshot()['files']['firestore']['count'], 0)
            finally:
                os.chdir(previous)
                os.environ.clear()
                os.environ.update(old_env)

    def test_bounded_scan_marks_incomplete_instead_of_claiming_absence(self):
        with tempfile.TemporaryDirectory() as directory:
            old_env = os.environ.copy()
            try:
                os.environ['FIREBASE_EMULATORS_PATH'] = directory
                for index in range(257):
                    (Path(directory) / f'file-{index}').touch()
                self.assertFalse(startup.snapshot()['scanComplete'])
            finally:
                os.environ.clear()
                os.environ.update(old_env)


if __name__ == '__main__':
    unittest.main()
