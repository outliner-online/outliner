#!/usr/bin/env python3
"""Exercise native failed readiness without crediting tests or writing a pointer."""
import argparse
import copy
from datetime import datetime
from functools import partial
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from loguru import logger

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('native_receipt', ROOT / 'scripts/ci/record-runtime-admission.py')
receipt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receipt)
registry = receipt.registry


def write_json(path, value):
    path.write_text(json.dumps(value, sort_keys=True, indent=2) + '\n')


def without_pm2(original, directory):
    """Expose original executables through temporary links, excluding only pm2."""
    registry.require(shutil.which('pm2', path=original), 'Normal consumer pm2 is missing')
    result = []
    for index, item in enumerate(original.split(os.pathsep)):
        source = Path(item or '.').resolve()
        if shutil.which('pm2', path=str(source)):
            shadow = directory / str(index)
            shadow.mkdir()
            for entry in source.iterdir():
                if entry.name != 'pm2':
                    (shadow / entry.name).symlink_to(entry)
            result.append(str(shadow))
        else:
            result.append(str(source))
    controlled = os.pathsep.join(result)
    registry.require(not shutil.which('pm2', path=controlled), 'Missing-pm2 control was not armed')
    return controlled


def require_failed_startup(state, env, completed, report, admission):
    registry.require(receipt.startup.valid_record(state), 'Invalid native startup evidence')
    registry.require(state.get('status') == 'failed' and state.get('phase') == 'pre_readiness'
        and state.get('prerequisite') == 'pm2' and state.get('exit_code') == 1
        and state.get('child_exit_code') == 1 and state.get('command_started') is True
        and state.get('attempt') == 2 and state.get('shard') == 'basic'
        and state.get('execution_id') == env['E2E_EXECUTION_ID']
        and re.fullmatch('[a-f0-9]{32}', state.get('nonce', '')),
        'Native failure did not identify the deliberate missing prerequisite')
    intervals = state.get('attempt_intervals', [])
    registry.require([item['attempt'] for item in intervals] == [1, 2]
        and all(item['last_phase'] == 'pre_readiness' for item in intervals)
        and state.get('remaining_processes') == [] and not state.get('retained_service_processes')
        and 'cleanup_error' not in state and 'startup_completed' not in state
        and state.get('cleanup_finished_seconds', -1) >= intervals[-1]['ended_seconds']
        and 0 < state.get('budget_seconds', 0) <= 360,
        'Both bounded attempts and completed cleanup are required')
    registry.require(not any(path.exists() for path in (completed, report, admission)),
                     'Failed startup must have no completion, test report or admission receipt')


def checked_command(label, arguments, *, env, observations, expected=0, extra=None, timeout=90, diagnostic=None):
    stream = subprocess.PIPE if diagnostic is not None else subprocess.DEVNULL
    result = subprocess.run(arguments, env=dict(env, **(extra or {})),
                            stdout=stream, stderr=stream, text=True, timeout=timeout)
    outcome = dict(name=label, exitCode=result.returncode)
    observations.append(outcome)
    if diagnostic is not None:
        if (len(result.stdout) <= 1024 and len(result.stderr) <= 1024
                and (not result.stdout or result.stdout.startswith(('Validated runtime admission without promotion: ',
                                                                     'Native runtime admission refused: ')))
                and (not result.stderr or re.fullmatch(
                    r'E2E runtime registry operation failed: [A-Za-z0-9 ,()_-]+\n', result.stderr))):
            outcome['diagnostic'] = dict(stdout=result.stdout, stderr=result.stderr)
        else:
            outcome['diagnostic'] = dict(category='unexpected_or_oversized', stdoutBytes=len(result.stdout),
                                         stderrBytes=len(result.stderr))
        registry.require((result.stdout, result.stderr) == diagnostic, 'Unexpected control refusal category')
    logger.info('{} completed with exit {}', label, result.returncode)
    if expected is not None:
        registry.require(result.returncode == expected, 'Unexpected control command outcome')
    return result.returncode


def run_control(digest, proof_root, output, env):
    identity = registry.producer_identity(env)
    registry.require(subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
                     == identity['sourceCommit'], 'Negative control checkout mismatch')
    registry.require(env['E2E_PROJECT'] == 'basic' and env['E2E_BROWSER'] == 'chromium'
        and env['E2E_RUNTIME_IMAGE'] == registry.IMAGE + '@' + digest
        and env['E2E_EXECUTION_ID'] == identity['runId'] + '-' + identity['runAttempt'],
        'Negative control consumer identity mismatch')
    context_path = Path('job_logs/execution-context.json')
    context = json.loads(context_path.read_text())
    registry.require(context.get('commit') == identity['sourceCommit']
        and context.get('project') == 'basic' and context.get('executionId') == env['E2E_EXECUTION_ID']
        and context.get('runId') == identity['runId'] and context.get('runAttempt') == identity['runAttempt'],
        'Negative control execution context mismatch')
    started = int(datetime.fromisoformat(context['startedAt'].replace('Z', '+00:00')).timestamp() * 1e9)
    summary = dict(schema=1, identity=identity, image=env['E2E_RUNTIME_IMAGE'], status='running', commands=[])
    api = registry.Registry(env['GITHUB_ACTOR'], env['GH_TOKEN'])
    before = None
    proof_names = ['proof.json', 'runtime-admission-basic.json', 'runtime-admission-firefox-selection-basic.json']
    proof_bytes = {name: (proof_root / name).read_bytes() for name in proof_names}

    command = partial(checked_command, env=env, observations=summary['commands'])

    def snapshot(label):
        pointer = api.get('manifests', registry.GOOD, missing=True)
        pointer_record = dict(pointerPresent=pointer is not None)
        if pointer is not None:
            (output / (label + '-pointer.oci.json')).write_bytes(pointer[1])
            pointer_record.update(pointerDigest=pointer[0], pointerSha256=hashlib.sha256(pointer[1]).hexdigest())
        write_json(output / (label + '-pointer-metadata.json'), pointer_record)
        destination = output / (label + '-resolver-output.txt')
        registry.require(not destination.exists(), 'Existing resolver capture')
        command(label + '-resolve', [sys.executable, 'scripts/ci/e2e-runtime-registry.py', 'resolve'],
                extra={'GITHUB_OUTPUT': str(destination.resolve())}, timeout=150)
        raw_resolution = destination.read_bytes()
        fields = dict(line.split('=', 1) for line in raw_resolution.decode().splitlines())
        resolution = json.loads(fields['resolution'])
        registry.require(fields['image'] == resolution['image'], 'Inconsistent ordinary resolution')
        if pointer is None:
            registry.require(resolution.get('bootstrap') is True, 'Pointer absence and resolution disagree')
            value = dict(pointerPresent=False, resolution=resolution)
            original = None
        else:
            reference, original = pointer
            registry.require(resolution.get('pointerDigest') == reference
                             and resolution.get('bootstrap') is False, 'Pointer changed during snapshot')
            value = dict(pointerPresent=True, pointerDigest=reference,
                         pointerSha256=hashlib.sha256(original).hexdigest(), resolution=resolution)
        write_json(output / (label + '-selection.json'), value)
        return original, raw_resolution, value

    def validate(label, basic, refusal=None):
        registry.require(all((proof_root / name).read_bytes() == original for name, original in proof_bytes.items()),
                         'An original native proof changed before validation')
        submitted = basic.read_bytes() if basic.exists() else None
        if refusal == 'Missing native admission receipt':
            registry.require(submitted is None, 'The deliberate missing receipt is present')
        diagnostic = ('', 'E2E runtime registry operation failed: ' + refusal + '\n') if refusal else (
            'Validated runtime admission without promotion: ' + env['E2E_RUNTIME_IMAGE'] + '\n', '')
        result = command(label, [sys.executable, 'scripts/ci/e2e-runtime-registry.py', 'promote',
            '--validate-only', '--digest', digest, '--proof', str(proof_root / 'proof.json'),
            '--native-proof', str(basic), '--native-proof', str(proof_root / 'runtime-admission-firefox-selection-basic.json')],
            expected=1 if refusal else 0, timeout=150, diagnostic=diagnostic)
        registry.require(all((proof_root / name).read_bytes() == original for name, original in proof_bytes.items())
            and (basic.read_bytes() if basic.exists() else None) == submitted,
            'A proof changed while validation was running')
        return result

    try:
        before = snapshot('before')
        registry.require(validate('healthy-real-evidence', proof_root / 'runtime-admission-basic.json') == 0,
                         'The unmodified native positive evidence must be accepted')
        originals = output / 'original-evidence'
        originals.mkdir()
        for name in proof_names:
            shutil.copy2(proof_root / name, originals / name)
        shutil.copy2(context_path, originals / context_path.name)
        runtime_path = Path('job_logs/prebuilt-runtime-chromium.json')
        receipt.supervisor.completed_json_file(runtime_path, started)
        shutil.copy2(runtime_path, originals / runtime_path.name)
        report = Path('job_logs/native-runtime-tests.json')
        failed_receipt = output / 'failed-readiness-admission.json'
        completed = Path('job_logs/basic-startup-completed.json')
        registry.require(not any(path.exists() for path in (completed, report, failed_receipt)),
                         'Negative consumer must start without prior results')
        with tempfile.TemporaryDirectory(prefix='runtime-negative-path-') as directory:
            controlled = without_pm2(env['PATH'], Path(directory))
            for name in ['node', 'java', 'curl', 'nc', 'lsof', 'python3', 'bash']:
                normal = shutil.which(name, path=env['PATH'])
                changed = shutil.which(name, path=controlled)
                registry.require(normal and changed and Path(normal).resolve() == Path(changed).resolve(),
                                 'The negative PATH changed another prerequisite')
            code = command('native-missing-pm2-startup', ['bash', 'scripts/ci/run-e2e-startup.sh'],
                           expected=None, extra={'PATH': controlled}, timeout=420)
        command('verify-original-startup-evidence', [sys.executable, 'scripts/ci/verify-startup-evidence.py'])
        for name in ['basic-startup-status.json', 'setup-services-basic.log', 'basic-startup-evidence.json']:
            shutil.copy2(Path('job_logs') / name, originals / name)
        if completed.exists():
            shutil.copy2(completed, originals / completed.name)
        state = receipt.supervisor.completed_json_file('job_logs/basic-startup-status.json', started)
        registry.require(code == 1, 'Native startup must fail with exit 1')
        require_failed_startup(state, env, completed, report, failed_receipt)
        command('reject-native-failed-readiness-receipt', [sys.executable, 'scripts/ci/record-runtime-admission.py',
                '--report', str(report), '--output', str(failed_receipt)], expected=1,
                diagnostic=('Native runtime admission refused: Native startup did not complete\n', ''))
        require_failed_startup(state, env, completed, report, failed_receipt)
        registry.require(validate('reject-missing-native-receipt', failed_receipt, 'Missing native admission receipt') == 1,
                         'Missing native evidence was not rejected')
        summary['nativeFailure'] = dict(prerequisite='pm2', phase=state['phase'], nonce=state['nonce'],
            exitCode=code, attempts=2, cleanupComplete=True, testReportPresent=False,
            testCredit=False, admissionReceiptPresent=False)
        # These are labelled counterexamples made from genuine receipts, never
        # replacements for original evidence or successful native identities.
        positive = json.loads((proof_root / 'runtime-admission-basic.json').read_text())
        mutated = output / 'negative-proof-copies'
        mutated.mkdir()
        stale_scope, stale_field = ('consumer', 'runAttempt') if int(identity['runAttempt']) > 1 else ('producer', 'runId')
        stale_value = str(int(identity['runAttempt']) - 1) if int(identity['runAttempt']) > 1 else before[2]['resolution']['buildRun']
        wrong_image = env['E2E_RUNTIME_IMAGE'][:-1] + ('0' if env['E2E_RUNTIME_IMAGE'][-1] != '0' else '1')
        variants = [('partial-startup', 'startup', 'prerequisite', None),
                    ('wrong-candidate', None, 'image', wrong_image),
                    ('stale-identity', stale_scope, stale_field, stale_value),
                    ('wrong-consumer-workflow', 'consumer', 'workflow', 'negative-control/different-workflow'),
                    ('wrong-producer-source', 'producer', 'sourceCommit', '0' * 40)]
        for name, scope, field, value in variants:
            changed = copy.deepcopy(positive)
            target = changed[scope] if scope else changed
            original = target[field]
            registry.require(value != original, 'Negative proof mutation must change the evidence')
            if value is None:
                del target[field]
            else:
                target[field] = value
            path = mutated / (name + '.json')
            write_json(path, changed)
            write_json(mutated / (name + '-mutation.json'), dict(kind='negative mutation', scope=scope,
                       field=field, original=original, replacement=value))
            refusal = 'Native service readiness was not verified' if name == 'partial-startup' else 'Native consumer proof identity mismatch'
            registry.require(validate('reject-' + name, path, refusal) == 1,
                             'Adversarial native evidence was not rejected')
        summary['status'] = 'passed'
    except Exception:
        summary['status'] = 'failed'
        raise
    finally:
        try:
            if before is not None:
                after = snapshot('after')
                summary['selectionUnchanged'] = before == after
                registry.require(before == after, 'Ordinary pointer bytes or resolution changed during control')
        except Exception:
            summary['status'] = 'failed'
            raise
        finally:
            write_json(output / 'control-summary.json', summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--digest', required=True)
    parser.add_argument('--proof-root', default='runtime-proof')
    args = parser.parse_args()
    output = Path('job_logs/runtime-negative-control')
    output.mkdir(parents=True, exist_ok=True)
    logger.remove()
    logger.add(sys.stdout, format='{message}', backtrace=False, diagnose=False)
    logger.add(output / 'control.log', format='{message}', backtrace=False, diagnose=False)
    try:
        run_control(args.digest, Path(args.proof_root), output, os.environ)
        logger.info('Native failed readiness receives no test credit or promotion; ordinary selection is unchanged')
        return 0
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        logger.error('Native runtime negative admission control failed')
        return 1


if __name__ == '__main__':
    sys.exit(main())
