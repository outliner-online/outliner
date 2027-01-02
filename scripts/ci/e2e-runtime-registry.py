"""OCI last-good pointer. CLI always uses the existing GHCR package namespace."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import urllib.error
import urllib.parse
import urllib.request

REPO = 'outliner-online/outliner'
IMAGE = 'ghcr.io/' + REPO
GOOD = 'e2e-runtime-good-v1'
IME_GOOD = 'native-ime-runtime-good-v1'
IME_VERIFIED = 'firefox-fcitx5-mozc,chrome-fcitx5-mozc'
INDEX = 'application/vnd.oci.image.index.v1+json'
MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
WORKFLOW = REPO + '/.github/workflows/e2e-runtime.yml@refs/heads/main'
PREFIX = 'io.outliner.runtime.'
DIGEST = re.compile(r'sha256:[a-f0-9]{64}\Z')


class ProtocolError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise ProtocolError(message)


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, separators=(',', ':'), sort_keys=True).encode()


def absent(status, body):
    """An authenticated repository's explicit MANIFEST_UNKNOWN is the only bootstrap route."""
    if status != 404:
        return False
    try:
        errors = json.loads(body)['errors']
        return bool(errors) and all(e['code'] == 'MANIFEST_UNKNOWN' for e in errors)
    except (ValueError, KeyError, TypeError):
        return False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Registry:
    def __init__(self, actor, token, write=False, origin='https://ghcr.io'):
        self.origin = origin
        self.opener = urllib.request.build_opener(NoRedirect)
        auth = base64.b64encode((actor + ':' + token).encode()).decode()
        scope = urllib.parse.urlencode({'service': 'ghcr.io', 'scope': 'repository:' + REPO + (':pull,push' if write else ':pull')})
        status, _, body = self.request(self.origin + '/token?' + scope, headers={'Authorization': 'Basic ' + auth})
        require(status == 200, 'GHCR authentication failed')
        self.token = json.loads(body)['token']

    def request(self, url, method='GET', headers=None, data=None):
        req = urllib.request.Request(url, method=method, headers=headers or {}, data=data)
        try:
            response = self.opener.open(req, timeout=30)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            body = response.read(4 * 1024 * 1024 + 1)
            require(len(body) <= 4 * 1024 * 1024, 'Registry response exceeds budget')
            return response.status, response.headers, body

    def get(self, kind, reference, missing=False):
        require(kind in ('manifests', 'blobs'), 'Invalid registry resource')
        require(bool(DIGEST.fullmatch(reference)) or reference in (GOOD, IME_GOOD), 'Invalid registry reference')
        status, headers, body = self.request(self.origin + '/v2/' + REPO + '/' + kind + '/' + reference,
            headers={'Authorization': 'Bearer ' + self.token, 'Accept': INDEX + ', ' + MANIFEST + ', application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json'})
        if missing and absent(status, body):
            return None
        # GHCR config blobs may redirect to signed storage. Never forward auth.
        if kind == 'blobs' and status in (302, 307):
            target = headers.get('Location', '')
            parsed = urllib.parse.urlsplit(target)
            require(parsed.scheme == 'https' and parsed.hostname and parsed.hostname.endswith('.githubusercontent.com')
                    and not parsed.username and not parsed.password and parsed.port in (None, 443), 'Unsafe blob redirect')
            status, headers, body = self.request(target)
        require(status == 200, 'Registry read failed (HTTP ' + str(status) + ')')
        actual = digest(body)
        if DIGEST.fullmatch(reference):
            require(actual == reference, 'Registry content digest mismatch')
        else:
            require(headers.get('Docker-Content-Digest') == actual, 'Pointer content digest mismatch')
        return actual, body

    def put_good(self, payload, pointer=GOOD):
        require(pointer in (GOOD, IME_GOOD) or re.fullmatch(r'native-ime-runtime-verified-[1-9][0-9]*-[1-9][0-9]*', pointer),
                'Invalid promotion target')
        status, headers, _ = self.request(self.origin + '/v2/' + REPO + '/manifests/' + pointer, method='PUT',
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': INDEX}, data=payload)
        require(status == 201 and headers.get('Docker-Content-Digest') == digest(payload), 'Pointer promotion failed')


def producer_labels(source, run):
    require(bool(re.fullmatch('[a-f0-9]{40}', source)), 'Invalid producer source')
    require(bool(re.fullmatch('[1-9][0-9]*', run)), 'Invalid producer run')
    return {'org.opencontainers.image.source': 'https://github.com/' + REPO,
            'org.opencontainers.image.revision': source, PREFIX + 'workflow': WORKFLOW,
            PREFIX + 'ref': 'refs/heads/main', PREFIX + 'contract': '1', PREFIX + 'run': run}


def labels_for(source, run, version):
    require(bool(re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version)), 'Invalid Playwright version')
    return dict(producer_labels(source, run), **{PREFIX + 'playwright': version})


def validate_labels(labels):
    expected = labels_for(labels.get('org.opencontainers.image.revision', ''),
                          labels.get(PREFIX + 'run', ''), labels.get(PREFIX + 'playwright', ''))
    require(all(labels.get(k) == v for k, v in expected.items()), 'Untrusted runtime labels')
    return expected


def candidate(registry, reference, labels, size=None):
    require(bool(DIGEST.fullmatch(reference)), 'Noncanonical candidate digest')
    _, body = registry.get('manifests', reference)
    require(size is None or len(body) == size, 'Image manifest size mismatch')
    manifest = json.loads(body)
    require(manifest.get('schemaVersion') == 2 and manifest.get('mediaType') == MANIFEST, 'Expected single OCI image manifest')
    config = manifest['config']
    require(config.get('mediaType') == 'application/vnd.oci.image.config.v1+json', 'Invalid config media type')
    require(type(config.get('size')) is int and config['size'] > 0, 'Invalid config size')
    require(bool(DIGEST.fullmatch(config['digest'])), 'Invalid config digest')
    _, config_body = registry.get('blobs', config['digest'])
    require(len(config_body) == config['size'], 'Config size mismatch')
    config_json = json.loads(config_body)
    require(config_json.get('os') == 'linux' and config_json.get('architecture') == 'amd64', 'Unsupported runtime architecture')
    actual = config_json['config']['Labels']
    require(all(actual.get(k) == v for k, v in labels.items()), 'Image/pointer label mismatch')
    return len(body)


def ime_labels(source, run, attempt):
    require(bool(re.fullmatch('[1-9][0-9]*', attempt)), 'Invalid Native IME producer attempt')
    return dict(producer_labels(source, run),
                **{PREFIX + 'kind': 'native-ime', PREFIX + 'os': 'ubuntu-24.04', PREFIX + 'attempt': attempt})


def resolve(registry, bootstrap=None, native_ime=False, qualification=None):
    require(qualification is None or native_ime, 'Qualification is only for Native IME resolution')
    reference = IME_GOOD if native_ime else GOOD
    if qualification:
        reference = qualification['pointerDigest']
    pointer = registry.get('manifests', reference, missing=qualification is None)
    if pointer is None:
        # Prove read access AND immutable bytes of the known bootstrap, after
        # an explicit authenticated MANIFEST_UNKNOWN. No fallback on other errors.
        require(bootstrap is not None and not native_ime, 'No verified Native IME runtime exists yet')
        reference = bootstrap['image'].removeprefix(IMAGE + '@')
        require(bootstrap['image'] == IMAGE + '@' + reference and bool(DIGEST.fullmatch(reference)), 'Invalid bootstrap')
        registry.get('manifests', reference)
        return dict(image=bootstrap['image'], sourceCommit=bootstrap['sourceCommit'],
                    buildRun=bootstrap['buildRun'], bootstrap=True)
    pointer_digest, body = pointer
    index = json.loads(body)
    require(index.get('schemaVersion') == 2 and index.get('mediaType') == INDEX, 'Invalid good pointer')
    labels = index['annotations']
    if native_ime:
        expected = ime_labels(labels['org.opencontainers.image.revision'], labels[PREFIX + 'run'], labels[PREFIX + 'attempt'])
    else:
        expected = validate_labels(labels)
    verified = IME_VERIFIED if native_ime else 'chromium,firefox'
    require(labels == dict(expected, **{PREFIX + 'verified': verified}), 'Missing or unexpected verification annotations')
    entries = index['manifests']
    require(len(entries) == 1, 'Ambiguous good pointer')
    image = entries[0]
    require(image.get('mediaType') == MANIFEST and image.get('platform') == {'os': 'linux', 'architecture': 'amd64'}, 'Invalid runtime descriptor')
    require(type(image.get('size')) is int and image['size'] > 0, 'Invalid image descriptor size')
    candidate(registry, image['digest'], expected, image['size'])
    result = dict(image=IMAGE + '@' + image['digest'], sourceCommit=expected['org.opencontainers.image.revision'],
                  buildRun=expected[PREFIX + 'run'], bootstrap=False, pointerDigest=pointer_digest)
    if native_ime:
        result.update(runtime='native-ime', buildRunAttempt=expected[PREFIX + 'attempt'])
    if qualification:
        require(result['image'] == qualification['image'] and pointer_digest == qualification['pointerDigest'],
                'Verified Native IME pointer disagrees with the reviewed qualification')
    return result


def ime_qualification(record):
    require(isinstance(record, dict) and record.get('schema') == 2, 'No reviewed Native IME qualification for cutover')
    require(set(record) == {'schema', 'image', 'pointerDigest', 'runs', 'verification'}, 'Unexpected Native IME qualification fields')
    image = record['image']
    require(isinstance(image, str) and image.startswith(IMAGE + '@')
            and DIGEST.fullmatch(image.removeprefix(IMAGE + '@'))
            and DIGEST.fullmatch(record['pointerDigest']), 'Malformed qualified Native IME digest')
    runs = record['runs']
    require(isinstance(runs, dict) and set(runs) == {'compare', 'sameRepositoryPr', 'forkPr'}
            and all(isinstance(run, str) and re.fullmatch('[1-9][0-9]*-[1-9][0-9]*', run)
                    for run in [*runs.values(), record['verification']])
            and len({run.split('-')[0] for run in [*runs.values(), record['verification']]}) == 4,
            'Missing independent qualification runs')
    return record


def read_ime_qualification(path):
    return ime_qualification(json.loads(Path(path).read_text()))


def producer_identity(env):
    require(env.get('GITHUB_EVENT_NAME') in ('schedule', 'workflow_dispatch')
            and env.get('GITHUB_REF') == 'refs/heads/main'
            and env.get('GITHUB_REPOSITORY') == REPO and env.get('GITHUB_WORKFLOW_REF') == WORKFLOW,
            'Only scheduled or manual runs of the trusted main workflow may admit a runtime')
    source, run, attempt = (env.get(name, '') for name in ('GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT'))
    require(bool(re.fullmatch('[a-f0-9]{40}', source))
            and all(re.fullmatch('[1-9][0-9]*', value) for value in (run, attempt)),
            'Invalid native admission identity')
    return dict(repository=REPO, workflow=WORKFLOW, sourceCommit=source, sourceRef='refs/heads/main',
                runId=run, runAttempt=attempt)


def candidate_resolution(registry, reference, version, env):
    identity = producer_identity(env)
    labels = labels_for(identity['sourceCommit'], identity['runId'], version)
    candidate(registry, reference, labels)
    return dict(image=IMAGE + '@' + reference, sourceCommit=identity['sourceCommit'],
                buildRun=identity['runId'], buildRunAttempt=identity['runAttempt'],
                producerWorkflow=WORKFLOW, bootstrap=False, admission=True)


def validate_native_admission(reference, receipts, env):
    identity = producer_identity(env)
    require(isinstance(receipts, list) and len(receipts) == 2, 'Missing native consumer admission evidence')
    expected = {'basic': 'chromium', 'firefox-selection-basic': 'firefox'}
    seen = set()
    for receipt in receipts:
        require(isinstance(receipt, dict) and receipt.get('schema') == 1, 'Partial native admission receipt')
        project = receipt.get('project')
        require(project in expected and project not in seen and receipt.get('browser') == expected[project],
                'Wrong or duplicate native consumer shard')
        seen.add(project)
        require(receipt.get('image') == IMAGE + '@' + reference and receipt.get('producer') == identity
                and receipt.get('consumer') == identity, 'Native consumer proof identity mismatch')
        startup, tests = receipt.get('startup', {}), receipt.get('tests', {})
        require(startup.get('status') == 'passed' and startup.get('phase') == 'completion'
                and startup.get('executionId') == identity['runId'] + '-' + identity['runAttempt']
                and isinstance(startup.get('nonce'), str) and re.fullmatch('[a-f0-9]{32}', startup['nonce'])
                and startup.get('prerequisite') == 'ready', 'Native service readiness was not verified')
        require(tests.get('status') == 'passed' and type(tests.get('cases')) is int and tests['cases'] > 0
                and tests.get('executed') == tests['cases'] and type(tests.get('executed')) is int
                and isinstance(tests.get('reportSha256'), str)
                and re.fullmatch('[a-f0-9]{64}', tests['reportSha256']), 'Native test execution was not verified')
    return identity


def promotion_payload(registry, reference, proof, env):
    identity = validate_native_admission(reference, proof.get('nativeAdmission'), env)
    require(proof['image'] == IMAGE + '@' + reference and proof['sourceCommit'] == env['GITHUB_SHA']
            and proof['buildRun'] == env['GITHUB_RUN_ID']
            and proof.get('buildRunAttempt') == identity['runAttempt']
            and proof.get('producerWorkflow') == WORKFLOW, 'Verification proof identity mismatch')
    labels = labels_for(env['GITHUB_SHA'], env['GITHUB_RUN_ID'], proof['playwrightVersion'])
    engines = proof['engines']
    require([e['name'] for e in engines] == ['chromium', 'firefox'] and all(
        e.get('status') == 'passed' and re.fullmatch('[0-9]+', e.get('revision', ''))
        and e.get('version') for e in engines), 'Incomplete actual browser proof')
    size = candidate(registry, reference, labels)
    return pointer_payload(reference, size, labels, 'chromium,firefox')


def ime_promotion_payload(registry, reference, proof, env):
    identity = producer_identity(env)
    require(proof.get('schema') == 1 and proof.get('image') == IMAGE + '@' + reference
            and proof.get('producer') == identity and proof.get('os') == 'ubuntu-24.04',
            'Native IME proof identity mismatch')
    require(proof.get('firefox', {}).get('status') == 'passed'
            and proof['firefox'].get('stages') == 3 and proof['firefox'].get('controls') == 'passed'
            and proof.get('chrome', {}).get('status') == 'passed'
            and proof['chrome'].get('prediction') == 'observed'
            and all(isinstance(proof[b].get('version'), str) and proof[b]['version'].strip()
                    for b in ('firefox', 'chrome'))
            and proof.get('failedLaunchRejected') is True, 'Incomplete Native IME browser proof')
    labels = ime_labels(identity['sourceCommit'], identity['runId'], identity['runAttempt'])
    size = candidate(registry, reference, labels)
    return pointer_payload(reference, size, labels, IME_VERIFIED)


def pointer_payload(reference, size, labels, verified):
    return encode({'schemaVersion': 2, 'mediaType': INDEX,
        'annotations': dict(labels, **{PREFIX + 'verified': verified}),
        'manifests': [{'mediaType': MANIFEST, 'digest': reference, 'size': size,
                       'platform': {'os': 'linux', 'architecture': 'amd64'}}]})


def native_receipts(paths):
    values = []
    for file in paths:
        try:
            values.append(json.loads(Path(file).read_text()))
        except FileNotFoundError:
            raise ProtocolError('Missing native admission receipt') from None
    return values


def promote(registry, reference, proof, env, validate_only=False, native_ime=False, receipt_path=None):
    validate = ime_promotion_payload if native_ime else promotion_payload
    payload = validate(registry, reference, proof, env)
    if receipt_path:
        identity = producer_identity(env)
        receipt = dict(schema=1, image=IMAGE + '@' + reference, pointerDigest=digest(payload),
                       sourceCommit=identity['sourceCommit'], run=identity['runId'] + '-' + identity['runAttempt'])
        if validate_only:
            Path(receipt_path).write_bytes(encode(receipt) + b'\n')
        else:
            require(json.loads(Path(receipt_path).read_text()) == receipt, 'Native IME publication receipt mismatch')
    if not validate_only:
        # The real writer and read-only controls share every validation.
        if native_ime:
            if receipt_path:
                # Keep the verified index reachable by digest after the mutable candidate pointer advances.
                registry.put_good(payload, 'native-ime-runtime-verified-' + receipt['run'])
            registry.put_good(payload, IME_GOOD)
        else:
            registry.put_good(payload)
    return payload


def write_build_identity(env, output):
    identity = producer_identity(env)
    kind = env['RUNTIME_KIND']
    source, run, attempt = (identity[key] for key in ('sourceCommit', 'runId', 'runAttempt'))
    if kind == 'native-ime-runtime':
        labels = ime_labels(source, run, attempt)
    else:
        require(kind == 'e2e-runtime', 'Unknown runtime build kind')
        labels = labels_for(source, run, env['RUNTIME_VERSION'])
    print(f'tag={IMAGE}:{kind}-candidate-{run}-{attempt}', file=output)
    print('labels<<RUNTIME_LABELS', file=output)
    for key, value in labels.items():
        print(f'{key}={value}', file=output)
    print('RUNTIME_LABELS', file=output)


def write_resolution(result, output, native_ime=False):
    if native_ime:
        reference = result['image'].removeprefix(IMAGE + '@')
        require(result['runtime'] == 'native-ime' and result['bootstrap'] is False
                and result['image'] == IMAGE + '@' + reference
                and bool(DIGEST.fullmatch(reference)), 'Invalid Native IME resolution output')
        # Consumers supply the registry and repository literals in their container reference.
        print('digest=' + reference, file=output)
    else:
        print('image=' + result['image'], file=output)
    print('resolution=' + encode(result).decode(), file=output)


def hosted_ime_module():
    import sys

    # The resolver runs with -I from the first-party main checkout.
    sys.modules['runtime_registry'] = sys.modules[__name__]
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import native_ime_hosted
    return native_ime_hosted


def qualify_hosted_ime(hosted, registry, api, qualification):
    import importlib.util
    import sys

    result = resolve(registry, native_ime=True, qualification=qualification)
    hosted.verify_promotion(api, result)
    sys.path[:0] = [str(hosted.EVIDENCE / 'ubuntu'), str(hosted.EVIDENCE)]
    spec = importlib.util.spec_from_file_location('native_ime_comparison', hosted.EVIDENCE / 'ubuntu/compare-runtimes.py')
    comparison = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(comparison)
    hosted.verify_qualification(api, result, qualification, comparison.collect)


def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['resolve', 'candidate', 'promote', 'build-labels', 'stage-preview', 'qualification-key', 'qualify-native-ime'])
    parser.add_argument('--native-ime', action='store_true')
    parser.add_argument('--require-qualified', action='store_true')
    parser.add_argument('--digest')
    parser.add_argument('--proof')
    parser.add_argument('--promotion-receipt')
    parser.add_argument('--native-proof', action='append', default=[])
    parser.add_argument('--validate-only', action='store_true',
                        help='Validate promotion evidence with read scope and perform no pointer write')
    args = parser.parse_args()
    if args.validate_only and args.mode != 'promote':
        parser.error('--validate-only is supported only for promote')
    if args.mode == 'stage-preview':
        hosted_ime_module().stage_preview(Path(os.environ['IME_ARTIFACTS']), Path(os.environ['GITHUB_EVENT_PATH']),
                                         os.environ['GITHUB_SHA'],
                                         Path('job_logs/native-ime-qualification'))
        return
    if args.mode in ('qualification-key', 'qualify-native-ime'):
        hosted = hosted_ime_module()
        qualification = ime_qualification(dict(
            schema=2, image=os.environ['QUALIFICATION_IMAGE'], pointerDigest=os.environ['QUALIFICATION_POINTER'],
            verification=hosted.qualification_run(os.environ), runs=dict(
                compare=os.environ['COMPARE_RUN'], sameRepositoryPr=os.environ['SAME_REPOSITORY_RUN'],
                forkPr=os.environ['FORK_RUN'])))
        key = hosted.qualification_key(qualification)
        if args.mode == 'qualification-key':
            with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
                print('key=' + key, file=output)
            return
        require(os.environ['QUALIFICATION_KEY'] == key, 'Qualification inputs disagree with the hosted job key')
        token = os.environ['GH_TOKEN']
        api = hosted.Actions(token)
        qualify_hosted_ime(hosted, Registry(os.environ['GITHUB_ACTOR'], token), api, qualification)
        Path('qualification.json').write_bytes(encode(dict(qualification, verificationSource=os.environ['GITHUB_SHA'])) + b'\n')
        return
    if args.mode == 'build-labels':
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            write_build_identity(os.environ, output)
        return
    if args.native_ime and (args.mode == 'candidate' or args.native_proof):
        parser.error('Native IME uses the offline producer proof')
    if args.require_qualified and (args.mode != 'resolve' or not args.native_ime):
        parser.error('--require-qualified is only supported for Native IME resolution')
    qualification = read_ime_qualification('.github/container/native-ime-qualification.json') if args.require_qualified else None
    if args.promotion_receipt and (not args.native_ime or args.mode != 'promote'):
        parser.error('--promotion-receipt is only supported for Native IME promotion')
    if args.mode == 'promote':
        if args.native_ime and not args.promotion_receipt:
            parser.error('Native IME promotion requires a publication receipt')
        producer_identity(os.environ)
    registry = Registry(os.environ['GITHUB_ACTOR'], os.environ['GH_TOKEN'],
                        write=args.mode == 'promote' and not args.validate_only)
    if args.mode in ('resolve', 'candidate'):
        if args.mode == 'candidate':
            version = json.loads(Path('client/package-lock.json').read_text())['packages']['node_modules/playwright']['version']
            result = candidate_resolution(registry, args.digest, version, os.environ)
        else:
            bootstrap = None if args.native_ime else json.loads(Path('.github/container/e2e-runtime.json').read_text())
            result = resolve(registry, bootstrap, native_ime=args.native_ime, qualification=qualification)
            if args.native_ime:
                hosted = hosted_ime_module()
                api = hosted.Actions(os.environ['GH_TOKEN'])
                if qualification:
                    hosted.verify_approved(api, qualification)
                else:
                    hosted.verify_promotion(api, result)
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            write_resolution(result, output, native_ime=args.native_ime)
        print(('Resolved admission candidate: ' if args.mode == 'candidate' else 'Resolved verified runtime: ') + result['image'] + (' (explicit first bootstrap)' if result['bootstrap'] else ''))
    else:
        proof = json.loads(Path(args.proof).read_text())
        if not args.native_ime:
            proof['nativeAdmission'] = native_receipts(args.native_proof)
        promote(registry, args.digest, proof, os.environ, validate_only=args.validate_only, native_ime=args.native_ime,
                receipt_path=args.promotion_receipt)
        outcome = 'Validated runtime admission without promotion: ' if args.validate_only else 'Promoted verified runtime: '
        print(outcome + IMAGE + '@' + args.digest)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Never print registry responses, URLs, credentials or signed redirects.
        import sys
        detail = str(error) if isinstance(error, ProtocolError) else type(error).__name__
        print('E2E runtime registry operation failed: ' + detail, file=sys.stderr)
        sys.exit(1)
