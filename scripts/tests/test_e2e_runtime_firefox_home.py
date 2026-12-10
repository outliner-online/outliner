"""Actual owner/mode/subprocess environment checks; browser launch remains hosted."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
IMAGE = 'ghcr.io/outliner-online/outliner@sha256:' + 'a' * 64


class FirefoxHome(unittest.TestCase):
    def test_owned_private_home_is_scoped_to_prebuilt_firefox_browser_subprocess(self):
        script = r'''
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {spawnSync}=require('node:child_process');
const {firefoxLaunchOptions}=require('./scripts/ci/firefox-browser-home.cjs');
const original={...process.env};
assert.equal(process.env.DOT_PRIVATE_TEST_SENTINEL,undefined,'Inherited data reached fixture');
const first=firefoxLaunchOptions();
const second=firefoxLaunchOptions();
assert.notEqual(first.env.HOME,second.env.HOME);
assert.equal(fs.statSync(first.env.HOME).uid,process.getuid());
assert.equal(fs.statSync(first.env.HOME).mode&0o777,0o700);
assert.equal(JSON.stringify({...process.env})===JSON.stringify(original),true,'Parent environment changed');
assert.equal(first.env.npm_config_cache,process.env.npm_config_cache);
assert.equal(first.env.FIREBASE_EMULATORS_PATH,process.env.FIREBASE_EMULATORS_PATH);
const child=spawnSync(process.execPath,['-e',`
const fs=require('node:fs');
if(fs.statSync(process.env.HOME).uid!==process.getuid())process.exit(1);
`],{env:first.env,stdio:'ignore'});
assert.ifError(child.error);
assert.equal(child.status,0);
assert.deepEqual(firefoxLaunchOptions({...process.env,E2E_BROWSER:'chromium'}),{});
assert.deepEqual(firefoxLaunchOptions({...process.env,E2E_RUNTIME_IMAGE:undefined}),{});
'''
        with tempfile.TemporaryDirectory() as directory:
            env = dict(PATH=os.environ.get('PATH', os.defpath), LANG='C.UTF-8', E2E_BROWSER='firefox', E2E_RUNTIME_IMAGE=IMAGE,
                       HOME='/', RUNNER_TEMP=directory, npm_config_cache='/original-npm',
                       FIREBASE_EMULATORS_PATH='/original-firebase')
            result = subprocess.run(['node', '-e', script], cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
        verifier = (ROOT / 'scripts/ci/verify-e2e-runtime.cjs').read_text()
        self.assertIn('browserName === "firefox" ? firefoxLaunchOptions() : {}', verifier)
        # Producer has its normal same-user HOME; no consumer-specific adaptation.
        self.assertNotIn('firefoxLaunchOptions', (ROOT / 'scripts/ci/probe-e2e-runtime.cjs').read_text())

    def test_actual_playwright_config_passes_home_only_in_firefox_launch_options(self):
        with tempfile.TemporaryDirectory(prefix='.runtime-home-', dir=ROOT / 'client') as directory:
            location = Path(directory)
            (location / 'playwright.config.ts').write_text('''
import original from '../playwright.config';
export default {...original, testDir:'.', reporter:'line', workers:1, retries:0,
 outputDir:'results', projects:original.projects.filter(p=>p.name==='firefox-selection-basic')
 .map(p=>({...p,testDir:'.',testMatch:'home.spec.ts',testIgnore:[]}))};
''')
            (location / 'home.spec.ts').write_text('''
import {test,expect} from '@playwright/test';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
test('browser env retains process-owned HOME without changing runner HOME', async ({},info)=>{
 const env=info.project.use.launchOptions?.env;
 expect(process.env.HOME).toBe('/');
 expect(env.HOME).not.toBe(process.env.HOME);
 expect(fs.statSync(env.HOME).uid).toBe(process.getuid());
 expect(fs.statSync(env.HOME).mode&0o777).toBe(0o700);
 const child=spawnSync(process.execPath,['-e',`require('node:fs').writeFileSync(process.env.HOME+'/observed-home.json',JSON.stringify({home:process.env.HOME,uid:process.getuid()}))`],{env,stdio:'ignore'});
 expect(child.error).toBeUndefined();
 expect(child.status).toBe(0);
 const observed=JSON.parse(fs.readFileSync(env.HOME+'/observed-home.json','utf8'));
 expect(observed.home).toBe(env.HOME);
 expect(observed.uid).toBe(process.getuid());
});
''')
            env = dict(PATH=os.environ.get('PATH', os.defpath), LANG='C.UTF-8', HOME='/', RUNNER_TEMP=directory, E2E_BROWSER='firefox',
                       E2E_RUNTIME_IMAGE=IMAGE, E2E_DISABLE_COVERAGE='1')
            result = subprocess.run(['node', str(ROOT / 'client/node_modules/playwright/cli.js'),
                'test', '--config=' + str(location / 'playwright.config.ts')],
                cwd=ROOT / 'client', env=env, capture_output=True, text=True, timeout=45)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == '__main__':
    unittest.main()
