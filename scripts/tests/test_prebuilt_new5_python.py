"""Static interpreter routes; do not provision a runtime or contact package indexes."""
import ast
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
SOURCE = '85a6d1a161235711081b47f318194f08180db943'
ACTION = '.github/actions/prebuilt-new5-pilot/action.yml'


class PythonRoutes(unittest.TestCase):
    def test_baseline_unchanged_and_candidate_uses_image_venv(self):
        original = yaml.safe_load(subprocess.check_output(
            ['git', 'show', f'{SOURCE}:{ACTION}'], cwd=ROOT, text=True))['runs']['steps']
        current = yaml.safe_load((ROOT / ACTION).read_text())['runs']['steps']
        old_python = next(s for s in original if s.get('uses') == 'actions/setup-python@v7')
        new_python = next(s for s in current if s.get('uses') == 'actions/setup-python@v7')
        self.assertEqual(new_python['if'], "inputs.variant == 'baseline'")
        self.assertEqual({k: v for k, v in new_python.items() if k != 'if'}, old_python)
        for name in ['Install existing supervision dependencies', 'Record safe result and timing evidence']:
            old = next(s for s in original if s.get('name') == name)
            new = next(s for s in current if s.get('name') == name)
            self.assertEqual(new['if'], ("always() && " if 'Record' in name else '') + "inputs.variant == 'baseline'")
            self.assertEqual({k: v for k, v in new.items() if k != 'if'}, {k: v for k, v in old.items() if k != 'if'})
        candidate = next(s for s in current if s.get('id') == 'candidate-python')
        self.assertEqual(candidate['if'], "inputs.variant == 'candidate'")
        self.assertEqual(candidate['run'], '''set -euo pipefail
/usr/bin/python3 --version
/usr/bin/python3 -m venv "$RUNNER_TEMP/new5-python"
echo "$RUNNER_TEMP/new5-python/bin" >> "$GITHUB_PATH"
"$RUNNER_TEMP/new5-python/bin/python3" -m pip install --disable-pip-version-check --timeout 15 --retries 1 loguru==0.7.3 PyYAML==6.0.3
''')
        finish = next(s for s in current if s.get('name', '').startswith('Record candidate evidence'))
        self.assertEqual(finish['if'], "always() && inputs.variant == 'candidate'")
        self.assertEqual(finish['run'], '/usr/bin/python3 scripts/ci/prebuilt-new5-evidence.py finish')
        self.assertIn('steps.candidate-python.outcome', finish['env']['PILOT_PYTHON_BOOTSTRAP_OUTCOME'])
        # No change to startup, real browser/Firebase gates, npm, shard, or artifact routing.
        changed_names = {'Install existing supervision dependencies', 'Record safe result and timing evidence'}
        for old in original:
            if old.get('uses') == 'actions/setup-python@v7' or old.get('name') in changed_names:
                continue
            self.assertIn(old, current)
        for file in ['.github/workflows/ci-test-e2e.yml', '.github/actions/setup-e2e-deps/action.yml']:
            self.assertEqual((ROOT / file).read_bytes(), subprocess.check_output(['git', 'show', f'{SOURCE}:{file}'], cwd=ROOT))

    def test_final_evidence_survives_failed_bootstrap_and_poisoned_path(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ['package-lock.json', 'client/package-lock.json',
                         'server/package-lock.json', 'functions/package-lock.json']:
                path = root / name
                path.parent.mkdir(exist_ok=True)
                path.write_text('{}')
            env = dict(os.environ, PATH='/unusable-host-python', GITHUB_SHA=SOURCE,
                       GITHUB_RUN_ID='48502086102', GITHUB_RUN_ATTEMPT='1',
                       PILOT_PYTHON_BOOTSTRAP_OUTCOME='failure', PILOT_TEST_OUTCOME='skipped')
            script = str(ROOT / 'scripts/ci/prebuilt-new5-evidence.py')
            init = subprocess.run(['/usr/bin/python3', script, 'init', 'candidate', 'unique-new-pair'],
                                  cwd=root, env=env, capture_output=True, timeout=5)
            self.assertEqual(init.returncode, 0)
            finish = subprocess.run(['/usr/bin/python3', script, 'finish'], cwd=root,
                                    env=env, capture_output=True, timeout=5)
            self.assertEqual(finish.returncode, 1)
            record = json.loads((root / 'job_logs/pilot-measurement.json').read_text())
            self.assertEqual(record['status'], 'unsuccessful-measurement')
            self.assertEqual(record['sourceCommit'], SOURCE)
            self.assertEqual(record['cacheNamespace'], 'unique-new-pair')
            self.assertEqual(record['pythonBootstrap']['outcome'], 'failure')
            self.assertEqual(record['pythonBootstrap']['interpreter'], '/usr/bin/python3')
            self.assertRegex(record['pythonBootstrap']['version'], r'^3\.\d+\.\d+$')

    def test_candidate_python_sources_parse_as_jammy_python310(self):
        # Candidate execution chain: startup shell nonce/completion use stdlib;
        # supervisor adds loguru only for E2E, evidence/verification remain stdlib.
        for file in ['run-bounded-e2e.py', 'verify-startup-evidence.py',
                     'prebuilt-new5-evidence.py', 'prebuilt-new5-startup.py']:
            with self.subTest(file=file):
                source = (ROOT / 'scripts/ci' / file).read_text()
                tree = ast.parse(source, feature_version=(3, 10))
                # Known newer stdlib APIs would require an explicit compatibility review.
                for node in ast.walk(tree):
                    if isinstance(node, ast.Attribute):
                        self.assertNotIn(node.attr, {'TaskGroup', 'UTC', 'walk', 'is_junction'})
                    if isinstance(node, ast.Import):
                        self.assertNotIn('tomllib', [item.name for item in node.names])
        shell = (ROOT / 'scripts/ci/run-e2e-startup.sh').read_text()
        completion = shell.split("python3 - <<'PY'\n", 1)[1].split('\nPY', 1)[0]
        ast.parse(completion, feature_version=(3, 10))
        self.assertIn("python3 -c 'import uuid; print(uuid.uuid4().hex)'", shell)


if __name__ == '__main__':
    unittest.main()
