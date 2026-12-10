"""Production entrypoint contracts. Runtime launch is verified in native CI."""
import json
from pathlib import Path
import subprocess
import unittest
import yaml

ROOT = Path(__file__).resolve().parents[2]


def read(name):
    return yaml.safe_load((ROOT / name).read_text())



class Runtime(unittest.TestCase):
    def test_required_entrypoint_and_manifest(self):
        workflow = read('.github/workflows/ci-test-e2e.yml')
        job = workflow['jobs']['e2e-test']
        manifest = json.loads((ROOT / '.github/container/e2e-runtime.json').read_text())
        self.assertEqual(job['container'], {'image': '${{ needs.resolve-runtime.outputs.image }}', 'credentials': {
            'username': '${{ github.actor }}', 'password': '${{ github.token }}'}})
        self.assertEqual(job['permissions'], {'contents': 'read', 'pull-requests': 'write', 'packages': 'read'})
        self.assertEqual(job['needs'], 'resolve-runtime')
        self.assertEqual(job['env']['E2E_RUNTIME_IMAGE'], '${{ needs.resolve-runtime.outputs.image }}')
        self.assertEqual(job['env']['E2E_RUNTIME_RESOLUTION'], '${{ needs.resolve-runtime.outputs.resolution }}')
        self.assertEqual(job['env']['NODE_PATH'], '')
        self.assertEqual(job['env']['PLAYWRIGHT_BROWSERS_PATH'], '/ms-playwright')
        self.assertEqual(job['strategy']['matrix']['project'], [
            'basic', 'core-1', 'core-2', 'core-3', 'core-4', 'core-4b', 'core-5', 'core-6',
            'core-7', 'core-8', 'new-1', 'new-2-1', 'new-2-2', 'new-3a', 'new-3b',
            'new-4-1', 'new-4-2', 'new-5', 'auth', 'utils', 'server', 'yjs', 'tables-1',
            'tables-2', 'schedule', 'onprem', 'firefox-selection-core-4',
            'firefox-selection-core-4b', 'firefox-selection-new', 'firefox-selection-basic'])
        self.assertIs(job['strategy']['fail-fast'], False)
        self.assertNotIn('continue-on-error', job)
        setup = next(s for s in job['steps'] if s.get('id') == 'setup')
        self.assertEqual(setup['uses'], './.github/actions/setup-e2e-deps')
        self.assertEqual(setup['with']['runtime'], 'prebuilt')
        self.assertEqual(setup['with']['browser'], '${{ env.E2E_BROWSER }}')
        parent = read('.github/workflows/ci.yml')['jobs']['e2e-test']
        self.assertEqual(parent['uses'], './.github/workflows/ci-test-e2e.yml')
        self.assertEqual(parent['needs'], ['pr-guards', 'format', 'eslint-client', 'mcp-dependency-compat'])
        self.assertEqual(parent['if'], "needs.format.outputs.changes_pushed != 'true'")
        for project in ['new-2', 'new-3', 'new-4']:
            complete = workflow['jobs'][project + '-complete']
            self.assertEqual(complete['name'], f'e2e-test ({project})')
            self.assertEqual(complete['if'], 'always()')
            expected = ['e2e-test'] + ([] if project == 'new-3' else ['selection-coverage'])
            needs = complete['needs']
            self.assertEqual(needs if isinstance(needs, list) else [needs], expected)
            command = complete['steps'][-1]['run']
            self.assertIn('success', command)
            self.assertIn('verify-new4-shards.mjs' if project == 'new-4' else '$E2E_RESULT', command)
        bootstrap = next(s for s in job['steps'] if s['name'] == 'Prepare image-owned Python supervision')
        self.assertIn('/usr/bin/python3 -m venv', bootstrap['run'])
        self.assertFalse(any(s.get('uses', '').startswith('actions/setup-python@') for s in job['steps']))

    def test_no_acquisition_or_image_app_restore_on_prebuilt_route(self):
        action = read('.github/actions/setup-e2e-deps/action.yml')
        steps = action['runs']['steps']
        for step in steps:
            if step.get('name') in ['Use JDK 21', 'Cache Playwright browser', 'Install OS packages and Playwright browser']:
                self.assertEqual(step['if'], "inputs.runtime == 'direct'")
        prebuilt = next(s for s in steps if s.get('name') == 'Verify prebuilt OS and prepare locked browser')
        self.assertEqual(prebuilt['if'], "inputs.runtime == 'prebuilt'")
        self.assertIn('node scripts/ci/verify-e2e-runtime.cjs', prebuilt['run'])
        self.assertNotIn('/cache/', str(action))
        source = (ROOT / 'scripts/ci/verify-e2e-runtime.cjs').read_text()
        self.assertNotRegex(source, r'[\"\']install-deps[\"\']')
        self.assertNotIn('apt-get', source)
        self.assertNotIn('--with-deps', source)
        # Existing npm install semantics remain identical on both cache outcomes.
        npm = next(s for s in steps if s.get('name') == 'Install npm dependencies')
        self.assertEqual(npm['if'], "steps.cache-node-modules.outputs.cache-hit != 'true'")
        self.assertEqual(npm['env']['PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD'], '1')
        commands = [line.strip() for line in npm['run'].splitlines() if 'npm ci' in line]
        self.assertEqual(commands, ['npm ci', '(cd client && npm ci)',
                                   '(cd server && npm ci)', '(cd functions && npm ci)'])
        self.assertNotIn('npm ', prebuilt['run'])
        self.assertNotRegex(prebuilt['run'], r'apt-get|install-deps|--with-deps')
        for name in ['cache-node-modules', 'cache-firebase-cli']:
            cached = next(s for s in steps if s.get('id') == name)
            self.assertNotIn('restore-keys', cached['with'])
            self.assertIn('steps.runtime.outputs.suffix', cached['with']['key'])

    def test_actual_locked_sdk_revision_and_stale_root_rejection(self):
        script = r'''
const {browserMetadata} = require('./scripts/ci/verify-e2e-runtime.cjs');
const {registry} = require('./client/node_modules/playwright-core/lib/coreBundle.js').registry;
const path=require('node:path');
for(const name of ['chromium','firefox']) {
 const entry=registry.findExecutable(name==='chromium'?'chromium-headless-shell':'firefox');
 const manifest={browserRoot:path.dirname(entry.directory),browserPlatform:'ubuntu22.04-x64'};
 // Metadata must reject an old browser directory even before testing existence.
 let failed=false; try { browserMetadata({...manifest,browserRoot:'/stale-revision'},name); } catch(e) {
   failed=e.message==='Browser revision/path mismatch';
 }
 if(!failed) process.exit(1);
 // The real installed SDK must identify the revision from its own browsers.json.
 const descriptors=require('./client/node_modules/playwright-core/browsers.json').browsers;
 const d=descriptors.find(x=>x.name===entry.name);
 if(!entry.executablePath().includes('-'+d.revision+'/')) process.exit(1);
}
'''
        result = subprocess.run(['node', '-e', script], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_manifest_gate_fails_closed_without_acquisition(self):
        script = r'''
const {manifestGate} = require('./scripts/ci/verify-e2e-runtime.cjs');
const m = require('./.github/container/e2e-runtime.json');
const env = {E2E_RUNTIME_IMAGE:m.image, PLAYWRIGHT_BROWSERS_PATH:m.browserRoot};
// Platform/Node values are the executing runtime, not simulated dependencies.
const local = {...m, nodeMajor:Number(process.versions.node.split('.')[0])};
manifestGate(local, env);
for (const bad of [{...env,E2E_RUNTIME_IMAGE:'latest'}, {...env,NODE_PATH:'/cache/client/node_modules'},
 {...env,PLAYWRIGHT_BROWSERS_PATH:'/old'}, {...env,PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:'/old'}]) {
 let failed=false; try { manifestGate(local,bad); } catch { failed=true; }
 if(!failed) process.exit(1);
}
'''
        result = subprocess.run(['node', '-e', script], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
