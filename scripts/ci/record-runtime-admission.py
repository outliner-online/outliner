#!/usr/bin/env python3
"""Bind native startup and actual Playwright results to one scheduled candidate."""
import argparse
from datetime import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from loguru import logger

ROOT = Path(__file__).resolve().parents[2]


def module(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts/ci' / file)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


registry = module('runtime_registry', 'e2e-runtime-registry.py')
supervisor = module('runtime_supervisor', 'run-bounded-e2e.py')
startup = module('runtime_startup', 'verify-startup-evidence.py')


def receipt(report_path, env):
    identity = registry.producer_identity(env)
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    registry.require(commit == identity['sourceCommit'], 'Native admission checkout mismatch')
    project = env['E2E_PROJECT']
    browser = {'basic': 'chromium', 'firefox-selection-basic': 'firefox'}.get(project)
    registry.require(browser and browser == env['E2E_BROWSER'], 'Unsupported native admission shard')
    context = json.loads(Path('job_logs/execution-context.json').read_text())
    execution = identity['runId'] + '-' + identity['runAttempt']
    registry.require(context.get('executionId') == execution and context.get('project') == project
                     and context.get('commit') == commit and context.get('runId') == identity['runId']
                     and context.get('runAttempt') == identity['runAttempt'], 'Stale native admission context')
    started = int(datetime.fromisoformat(context['startedAt'].replace('Z', '+00:00')).timestamp() * 1e9)
    prefix = Path('job_logs') / (project + '-startup')
    state = supervisor.completed_json_file(str(prefix) + '-status.json', started)
    registry.require(startup.valid_record(state) and state.get('status') == 'passed'
                     and state.get('phase') == 'completion' and state.get('exit_code') == 0
                     and state.get('startup_completed') is True and state.get('prerequisite') == 'ready'
                     and state.get('shard') == project and state.get('execution_id') == execution,
                     'Native startup did not complete')
    supervisor.startup_completion(str(prefix) + '-completed.json', started,
        dict(status='completed', shard=project, execution_id=execution, nonce=state['nonce']))
    runtime = supervisor.completed_json_file('job_logs/prebuilt-runtime-' + browser + '.json', started)
    registry.require(runtime.get('status') == 'verified' and runtime.get('image') == env['E2E_RUNTIME_IMAGE']
                     and runtime.get('sourceCommit') == commit and runtime.get('buildRun') == identity['runId']
                     and runtime.get('commit') == commit and runtime.get('runId') == identity['runId']
                     and runtime.get('runAttempt') == identity['runAttempt'] and runtime.get('browser') == browser,
                     'Native browser receipt identity mismatch')
    report = supervisor.completed_json_file(report_path, started)
    report_start = datetime.fromisoformat(report['stats']['startTime'].replace('Z', '+00:00')).timestamp()
    startup_end = datetime.fromisoformat(state['updated_at']).timestamp()
    registry.require(report_start >= startup_end, 'Native tests predate verified startup')
    def tests(suite):
        for spec in suite.get('specs', []):
            yield from spec['tests']
        for child in suite.get('suites', []):
            yield from tests(child)
    registry.require(all(test.get('projectName') == project for test in tests(report)),
                     'Native test report belongs to another shard')
    counts = supervisor.execution_counts(report_path, started)
    cases = counts['expected'] + counts['flaky']
    return dict(schema=1, image=env['E2E_RUNTIME_IMAGE'], producer=identity, consumer=identity,
        project=project, browser=browser,
        startup=dict(status='passed', phase='completion', executionId=execution,
                     nonce=state['nonce'], prerequisite='ready'),
        tests=dict(status='passed', cases=cases, executed=cases,
                   reportSha256=hashlib.sha256(Path(report_path).read_bytes()).hexdigest()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--report', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    logger.remove()
    logger.add(sys.stdout, format='{message}', backtrace=False, diagnose=False)
    logger.add('job_logs/runtime-admission.log', format='{message}', backtrace=False, diagnose=False)
    output = Path(args.output)
    output.unlink(missing_ok=True)
    try:
        value = receipt(args.report, os.environ)
        output.write_text(json.dumps(value, sort_keys=True) + '\n')
        logger.info('Native runtime admission verified for {}', value['project'])
        return 0
    except registry.ProtocolError as error:
        # ProtocolError messages are fixed validation categories, never report bytes.
        logger.error('Native runtime admission refused: {}', str(error))
        return 1
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # No untrusted service bytes, report titles, paths or environment in diagnostics.
        logger.error('Native runtime admission evidence is missing, failed, stale or mismatched')
        return 1


if __name__ == '__main__':
    sys.exit(main())
