#!/usr/bin/env python3
"""Allowlisted pilot measurements. Job started_at must be joined by the operator."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import sys

IMAGE = 'ghcr.io/outliner-online/outliner@sha256:ded22441e0038e22ddae4f9d72df65b6ee6f97c15397c4fe01008f7981cd9edc'
IMAGE_COMMIT = '39ad4b20d46ed9d5bb3b01d646a296fda7500a70'


def now():
    return datetime.now(timezone.utc).isoformat()


def update(mode, args):
    root = Path('job_logs')
    root.mkdir(exist_ok=True)
    file = root / 'pilot-measurement.json'
    if mode == 'init':
        variant, namespace = args
        lockfiles = ['package-lock.json', 'client/package-lock.json',
                     'server/package-lock.json', 'functions/package-lock.json']
        record = dict(variant=variant, cacheNamespace=namespace,
                      sourceCommit=os.environ['GITHUB_SHA'],
                      runId=os.environ['GITHUB_RUN_ID'], runAttempt=os.environ['GITHUB_RUN_ATTEMPT'],
                      firstStepObservedAt=now(), jobStartedAt=None,
                      runnerImage={key: os.environ.get(key) for key in ('ImageOS', 'ImageVersion', 'RUNNER_ARCH')},
                      image=IMAGE if variant == 'candidate' else None,
                      imageSourceCommit=IMAGE_COMMIT if variant == 'candidate' else None,
                      imageBuildRun='48436438901', imageBuildJob='148776393405',
                      lockfiles={p: hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in lockfiles},
                      status='unsuccessful-measurement')
        context = dict(browserEngine='chromium', project='new-5', ciShard='new-5',
                       executionId=f"{record['runId']}-{record['runAttempt']}",
                       commit=record['sourceCommit'], startedAt=now(), status='setup')
        (root / 'execution-context.json').write_text(json.dumps(context) + '\n')
    else:
        record = json.loads(file.read_text())
        if mode == 'test-start':
            record['testCommandStartedAt'] = now()
        elif mode == 'finish':
            record['status'] = 'unsuccessful-measurement'
            record['resultRecordedAt'] = now()
            record['testStepOutcome'] = os.environ.get('PILOT_TEST_OUTCOME', '')
            record['cacheHits'] = {key: os.environ.get(key, '') for key in
                                   ('PILOT_NPM_HIT', 'PILOT_TOOLS_HIT', 'PILOT_BROWSER_HIT')}
            try:
                report = json.loads((root / 'pilot-results.json').read_text())
                tests = []
                identities = []

                def collect(suite):
                    for spec in suite.get('specs', []):
                        tests.extend(spec['tests'])
                        identities.extend((spec['file'], spec['line'], spec['column'], spec['title'],
                                           test['projectName']) for test in spec['tests'])
                    for nested in suite.get('suites', []):
                        collect(nested)

                collect(report)
                record['collectionDigest'] = hashlib.sha256(json.dumps(sorted(identities)).encode()).hexdigest()
                results = [r for t in tests for r in t['results']]
                record['actualFirstTestStartedAt'] = min(r['startTime'] for r in results)
                record['counts'] = dict(collected=len(tests), attempts=len(results),
                                        retries=sum(max(0, len(t['results']) - 1) for t in tests))
                # The existing supervisor verifies completeness, attachments and exit.
                command = json.loads((root / 'new-5-command-status.json').read_text())
                record['commandOutcome'] = {key: command[key] for key in
                                            ('status', 'exit_code', 'command_started', 'updated_at')}
                runtime = json.loads((root / 'pilot-runtime.json').read_text())
                record['runtime'] = {key: runtime[key] for key in
                                     ('node', 'java', 'playwrightVersion', 'browserVersion', 'chromiumRevision')}
                if (record['testStepOutcome'] == 'success' and tests and runtime['status'] == 'passed'
                        and command['status'] == 'passed' and command['exit_code'] == 0):
                    record['status'] = 'passed'
            except (OSError, ValueError, KeyError, TypeError):
                pass
        else:
            raise ValueError('Unknown measurement phase')
    if record['variant'] == 'candidate':
        # Standard library only: evidence must survive venv/pip bootstrap failure.
        record['pythonBootstrap'] = dict(interpreter=sys.executable, version=sys.version.split()[0],
                                       route='image-owned-venv',
                                       outcome=os.environ.get('PILOT_PYTHON_BOOTSTRAP_OUTCOME', 'not-observed'))
    file.write_text(json.dumps(record, indent=2) + '\n')
    return mode != 'finish' or record['status'] == 'passed'


if __name__ == '__main__':
    raise SystemExit(0 if update(sys.argv[1], sys.argv[2:]) else 1)
