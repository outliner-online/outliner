"""Read-only promotion validation observes real HTTP requests and pointer bytes."""
import copy
import json
from pathlib import Path
import subprocess
from test_daily_e2e_runtime import RuntimeFixture, ENV, ROOT, r


class ValidateOnly(RuntimeFixture):
    def test_valid_native_proof_reads_candidate_without_put_and_default_writes_once(self):
        self.promote()
        before = (Path(self.temp.name) / r.GOOD).read_bytes()
        self.server.puts.clear()
        self.server.reads.clear()
        reader = r.Registry('actor', 'token', origin=self.registry.origin)
        self.assertEqual(self.server.scopes[-1], 'repository:outliner-online/outliner:pull')
        payload = r.promote(reader, self.image_digest, self.proof, ENV, validate_only=True)
        self.assertEqual(self.server.puts, [])
        self.assertEqual((Path(self.temp.name) / r.GOOD).read_bytes(), before)
        config = json.loads(self.body)['config']['digest']
        self.assertEqual(self.server.reads, [self.image_digest, config])
        r.promote(self.registry, self.image_digest, self.proof, ENV)
        self.assertEqual(self.server.puts, [payload])
        self.assertEqual(r.resolve(reader, self.bootstrap)['image'], self.proof['image'])

    def test_read_only_validation_rejects_bad_native_identity_and_bad_candidate(self):
        reader = r.Registry('actor', 'token', origin=self.registry.origin)
        invalid = copy.deepcopy(self.proof)
        invalid['nativeAdmission'][0]['startup']['prerequisite'] = 'pm2'
        with self.assertRaises(ValueError):
            r.promote(reader, self.image_digest, invalid, ENV, validate_only=True)
        self.assertEqual(self.server.puts, [])
        (Path(self.temp.name) / self.image_digest).write_bytes(b'corrupt actual OCI bytes')
        with self.assertRaises(ValueError):
            r.promote(reader, self.image_digest, self.proof, ENV, validate_only=True)
        self.assertEqual(self.server.puts, [])

    def test_validate_only_is_not_accepted_for_other_cli_operations(self):
        for mode in ['candidate', 'resolve']:
            result = subprocess.run(['python3', str(ROOT / 'scripts/ci/e2e-runtime-registry.py'),
                                     mode, '--validate-only'], capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 2)
            self.assertIn('--validate-only is supported only for promote', result.stderr)
