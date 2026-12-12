#!/usr/bin/env python3
"""Strict-runner only: confirmed observed priority1 download failover, not dpkg retry.
No host source/config mutation. Unsupported profiles return78 for legacy setup.
"""
import argparse
import ctypes
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import gzip
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.parse import urlsplit
from ubuntu_mirror_candidate import COMPONENTS, FIRST, OBSERVED_FIRSTS, fallback_plan, parse_mirrors, source_fields, reject_unsafe_source_metadata

ROOT = Path(__file__).resolve().parents[2]
FIRST_SECONDS = 150
RETRY_SECONDS = 270
RESERVE_SECONDS = 120
UNSUPPORTED = 78

# Reuse only the repository's established owned-descendant reader, not its E2E
# report policy. No other processes are selected or signalled.
spec = importlib.util.spec_from_file_location('owned_e2e', ROOT / 'scripts/ci/run-bounded-e2e.py')
owned = importlib.util.module_from_spec(spec)
spec.loader.exec_module(owned)


def supervise(argv, seconds, log):
    if seconds <= 0:
        return 124
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0):
        return 125
    interrupted = [None]
    previous = {sig: signal.signal(sig, lambda number, _frame: interrupted.__setitem__(0, number))
                for sig in (signal.SIGTERM, signal.SIGINT)}
    child = None
    started = time.monotonic()
    reason = None
    stopping = None
    try:
        with log.open('ab') as stream:
            child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=stream,
                                     stderr=subprocess.STDOUT, start_new_session=True)
            while True:
                code = child.poll()
                rows = owned.descendants()
                for row in rows:
                    if row['ppid'] == os.getpid() and row['pid'] != child.pid:
                        try:
                            os.waitpid(row['pid'], os.WNOHANG)
                        except ChildProcessError:
                            pass
                rows = owned.descendants()
                now = time.monotonic()
                if reason is None:
                    if interrupted[0]:
                        reason = 128 + interrupted[0]
                    elif now - started >= seconds:
                        reason = 124
                    elif code is not None and rows:
                        reason = code if code > 0 else 125
                    elif code is not None:
                        return code if code >= 0 else 128 - code
                    if reason is not None:
                        stopping = now
                if reason is not None:
                    for row in rows:
                        if row['state'] != 'Z':
                            try:
                                os.kill(row['pid'], signal.SIGTERM if now - stopping < 0.8 else signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                            except PermissionError:
                                return 125
                    if code is not None and not rows:
                        return reason
                    if now - stopping > 1.5:
                        return 125  # Cleanup uncertain: never retry or enter dpkg.
                time.sleep(0.02)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def read_public(path, cap):
    if path.resolve() != path or not path.is_file() or path.stat().st_size > cap:
        raise ValueError('unsupported-public-file')
    return path.read_text()


def source_shape_summary(sources):
    """Bounded fixed enums only; no raw field, URI, path or exception output."""
    suite_sets = {
        frozenset(('resolute', 'resolute-updates', 'resolute-backports')): 'archive-three',
        frozenset(('resolute-security',)): 'security-only',
        frozenset(('resolute', 'resolute-updates', 'resolute-backports', 'resolute-security')): 'archive-and-security',
    }
    public_uris = {'mirror+file:/etc/apt/apt-mirrors.txt': 'image-mirrorlist'}
    for scheme in ('http', 'https'):
        for suffix in ('/ubuntu', '/ubuntu/'):
            public_uris[scheme + '://security.ubuntu.com' + suffix] = 'security-' + scheme
            public_uris[scheme + '://archive.ubuntu.com' + suffix] = 'archive-' + scheme
    for suffix in ('/ubuntu', '/ubuntu/'):
        public_uris['http://us-east-2.ec2.archive.ubuntu.com' + suffix] = 'ec2-http'
    blocks = [block for block in re.split(r'\n[ \t]*\n', sources) if block.strip()]
    rows = []
    unknown = max(0, len(blocks) - 8)
    for block in blocks[:8]:
        try:
            fields = source_fields(block)
        except ValueError:
            fields = {}
        suite = suite_sets.get(frozenset(fields.get('Suites', '').split()), 'other')
        uri = public_uris.get(fields.get('URIs'), 'other')
        rows.append({
            'components': 'ubuntu-four' if set(fields.get('Components', '').split()) == COMPONENTS else 'other',
            'enabled': {'': 'default', 'yes': 'yes', 'no': 'no'}.get(fields.get('Enabled', '').lower(), 'other'),
            'signed_by': 'ubuntu-archive-keyring' if fields.get('Signed-By') == '/usr/share/keyrings/ubuntu-archive-keyring.gpg' else 'other',
            'suites': suite,
            'types': 'deb' if fields.get('Types') == 'deb' else 'other',
            'uri': uri,
        })
        unknown += suite == 'other' or uri == 'other'
    return {'paragraphs': rows, 'unknown_count': unknown}


def profile(etc):
    sources = read_public(etc / 'sources.list.d/ubuntu.sources', 16384)
    # Unsafe source options must win over every unsupported-profile exit.
    reject_unsafe_source_metadata(sources)
    mirrors = read_public(etc / 'apt-mirrors.txt', 4096)
    print('APT-MIRROR source-shape=' + json.dumps(source_shape_summary(sources), sort_keys=True), flush=True)
    # A diagnostic only: never log raw URI credentials, config or exception text.
    keys = set()
    for line in mirrors.splitlines():
        for token in line.split()[1:]:
            keys.add('priority' if token.startswith('priority:') else 'other')
    print('APT-MIRROR shape=' + json.dumps({'mirror_records': len([line for line in mirrors.splitlines() if line.strip() and not line.startswith('#')]),
                                           'metadata_keys': sorted(keys), 'source_format': 'deb822'}), flush=True)
    for path in [etc / 'sources.list', *sorted((etc / 'sources.list.d').iterdir())]:
        if not path.exists() or path.name == 'ubuntu.sources' or (path.suffix not in ('.list', '.sources') and path.name != 'sources.list'):
            continue
        text = read_public(path, 16384)
        if any(uri in text for uri in ('archive.ubuntu.com', 'security.ubuntu.com', 'mirror+file:')):
            raise ValueError('duplicate-or-unknown-ubuntu-source')
        for uri in re.findall(r'https?://[^\s\]]+', text):
            value = urlsplit(uri)
            if value.username or value.password or value.query or value.fragment:
                raise ValueError('nonpublic-source')
    nonce = 'a' * 32  # Validation placeholder only; real temporary path below is separate.
    first = parse_mirrors(mirrors)[0]
    plan = fallback_plan(sources, mirrors, first + 'pool/probe',
                         100, 595000, nonce, 'transport-error')
    return sources, mirrors, plan


def unrelated_microsoft_source(text):
    """Recognize only the runner image's public Ubuntu 26.04 Microsoft feed.

    The setup contract contains no Microsoft packages.  Resolution is still
    performed below with this source absent, so this shape check is only the
    narrow gate that permits that proof to be attempted.
    """
    meaningful = [line.strip() for line in text.splitlines()
                  if line.strip() and not line.lstrip().startswith('#')]
    if len(meaningful) != 1:
        return False
    try:
        tokens = shlex.split(meaningful[0], comments=True)
    except ValueError:
        return False
    if not tokens or tokens.pop(0) != 'deb':
        return False
    if not tokens or not tokens[0].startswith('['):
        return False
    option_tokens = []
    while tokens:
        token = tokens.pop(0)
        option_tokens.append(token)
        if token.endswith(']'):
            break
    options = ' '.join(option_tokens)[1:-1].split()
    allowed = {'arch=amd64,arm64,armhf', 'signed-by=/usr/share/keyrings/microsoft-prod.gpg'}
    if set(options) != allowed or len(tokens) != 3:
        return False
    uri, suite, component = tokens
    return (uri.rstrip('/') == 'https://packages.microsoft.com/ubuntu/26.04/prod'
            and suite == 'resolute' and component == 'main')


def has_unrelated_microsoft_source(etc):
    matches = []
    for path in sorted((etc / 'sources.list.d').iterdir()):
        if path.suffix not in ('.list', '.sources') or path.name == 'ubuntu.sources':
            continue
        text = read_public(path, 16384)
        if 'packages.microsoft.com' in text:
            matches.append(unrelated_microsoft_source(text))
    return matches == [True]


def microsoft_403_only(text):
    base = 'https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/'
    lines = text.splitlines()
    failure_lines = [line for line in lines if line.startswith('E: Failed to fetch ')]
    error_indexes = [index for index, line in enumerate(lines) if re.match(r'^Err:\d+\s+', line)]
    # APT may fall back from a refused InRelease request to Release before it
    # emits either a Failed-to-fetch line or the newer "does not have a
    # Release file" diagnostic. Both paths name the same exact signed-index
    # source; no other failed acquisition is made non-blocking.
    allowed = {base + 'InRelease', base + 'Release'}
    repository_error = re.compile(
        r'https://packages\.microsoft\.com/ubuntu/26\.04/prod resolute (?:InRelease|Release)$')
    errors_are_exact = bool(error_indexes)
    for index in error_indexes:
        error = re.sub(r'^Err:\d+\s+', '', lines[index])
        status = lines[index + 1] if index + 1 < len(lines) else ''
        if ((error not in allowed and repository_error.fullmatch(error) is None)
                or re.match(r'^\s*403\s+Forbidden(?:\s|\[|$)', status) is None):
            errors_are_exact = False
            break
    failure_is_exact = len(failure_lines) == 1 and any(
        failure_lines[0].startswith('E: Failed to fetch ' + target + ' ') for target in allowed)
    if failure_is_exact and re.search(r'\s403\s+Forbidden(?:\s|\[|$)', failure_lines[0]) is None:
        failure_is_exact = False
    return errors_are_exact and (failure_is_exact or not failure_lines)


def validate_release_current(release, now=None):
    """Validate freshness used only as evidence for source independence."""
    release_fields = {}
    for line in release.splitlines():
        field, separator, value = line.partition(':')
        if separator and not line.startswith((' ', '\t')):
            release_fields[field] = value.strip()
    try:
        release_date = parsedate_to_datetime(release_fields['Date'])
    except (KeyError, TypeError, ValueError, OverflowError) as error:
        raise ValueError('microsoft-catalog-validity-missing') from error
    if release_date.tzinfo is None:
        raise ValueError('microsoft-catalog-validity-missing')
    valid_until = None
    if 'Valid-Until' in release_fields:
        try:
            valid_until = parsedate_to_datetime(release_fields['Valid-Until'])
        except (TypeError, ValueError, OverflowError) as error:
            raise ValueError('microsoft-catalog-validity-missing') from error
        if valid_until.tzinfo is None:
            raise ValueError('microsoft-catalog-validity-missing')
    now = now or datetime.now(timezone.utc)
    # APT enforces a publisher's Valid-Until when present.  This separate
    # independence proof additionally refuses a catalog older than one week:
    # old signed metadata cannot prove the current source has no dependency.
    if (release_date > now + timedelta(seconds=10)
            or release_date < now - timedelta(days=7)
            or (valid_until is not None and valid_until < now)):
        raise ValueError('microsoft-catalog-not-current')


def participating_architectures():
    native = subprocess.check_output(['dpkg', '--print-architecture'], text=True, timeout=3).strip()
    foreign = subprocess.check_output(['dpkg', '--print-foreign-architectures'], text=True, timeout=3).split()
    architectures = {native, *foreign}
    if not architectures or any(not re.fullmatch(r'[a-z0-9][a-z0-9-]*', value) for value in architectures):
        raise ValueError('unsupported-package-architecture')
    return architectures


def microsoft_catalog_packages(directory, architectures):
    base = 'https://packages.microsoft.com/ubuntu/26.04/prod/dists/resolute/'
    indexes = tuple('main/binary-' + architecture + '/Packages.gz' for architecture in sorted(architectures))
    paths = ('Release', 'Release.gpg', *indexes)
    downloaded = {}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for relative in paths:
        target = directory / ('microsoft-' + relative.replace('/', '-'))
        with opener.open(base + relative, timeout=15) as response:
            data = response.read(32 * 1024 * 1024 + 1)
        if len(data) > 32 * 1024 * 1024:
            raise ValueError('microsoft-catalog-too-large')
        target.write_bytes(data)
        downloaded[relative] = target
    subprocess.check_call([
        'gpgv', '--keyring', '/usr/share/keyrings/microsoft-prod.gpg',
        str(downloaded['Release.gpg']), str(downloaded['Release'])],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    release = downloaded['Release'].read_text()
    try:
        validate_release_current(release)
    except ValueError as error:
        if str(error) == 'microsoft-catalog-not-current':
            print('APT-MIRROR proof=microsoft-source-independence phase=catalog-freshness '
                  'result=rejected reason=not-current', flush=True)
        raise
    expected = {}
    for digest, size, name in re.findall(r'(?m)^ ([0-9a-f]{64})\s+(\d+)\s+(\S+)$', release):
        if name in indexes:
            expected[name] = (digest, int(size))
    names = set()
    for index in indexes:
        package_bytes = downloaded[index].read_bytes()
        if expected.get(index) != (hashlib.sha256(package_bytes).hexdigest(), len(package_bytes)):
            raise ValueError('microsoft-catalog-hash-mismatch')
        for line in gzip.decompress(package_bytes).decode('utf-8').splitlines():
            field, separator, value = line.partition(':')
            if separator and field in ('Package', 'Provides'):
                for name in value.split(','):
                    normalized = re.sub(r'\s*\(.*', '', name).strip().split(':')[0]
                    if normalized:
                        names.add(normalized)
    return names


def resolved_package_names(transaction_rows):
    names = set()
    for row in transaction_rows:
        match = re.match(r'^(?:Inst|Conf|Remv)\s+(\S+)', row)
        if match:
            names.add(match.group(1).split(':')[0])
    return names


def package_providers(output):
    providers = {}
    for paragraph in output.split('\n\n'):
        fields = {}
        for line in paragraph.splitlines():
            field, separator, value = line.partition(':')
            if separator and not line.startswith((' ', '\t')):
                fields[field] = value.strip()
        package = fields.get('Package', '').split(':')[0]
        if package:
            providers.setdefault(package, set()).add(package)
        for provided in fields.get('Provides', '').split(','):
            name = re.sub(r'\s*\(.*', '', provided).strip().split(':')[0]
            if package and name:
                providers.setdefault(name, set()).add(package)
    return providers


def installed_package_providers():
    output = subprocess.check_output([
        'dpkg-query', '-W', '-f=${binary:Package}\t${Provides}\t${db:Status-Abbrev}\n',
    ], env={**os.environ, 'LC_ALL': 'C'}, text=True, timeout=10)
    providers = {}
    for line in output.splitlines():
        package, provided, status = line.split('\t', 2)
        if not status.startswith('ii'):
            continue
        package = package.split(':')[0]
        providers.setdefault(package, set()).add(package)
        for value in provided.split(','):
            name = re.sub(r'\s*\(.*', '', value).strip().split(':')[0]
            if name:
                providers.setdefault(name, set()).add(package)
    return providers


def dependency_closure_names(options, packages, transaction_rows=()):
    output = subprocess.check_output([
        'apt-cache', *options, 'depends', '--recurse', '--no-recommends', '--no-suggests',
        '--no-conflicts', '--no-breaks', '--no-replaces', '--no-enhances', *packages,
    ], env={**os.environ, 'LC_ALL': 'C'}, text=True, timeout=30)
    transaction_names = resolved_package_names(transaction_rows)
    names = set(packages) | transaction_names
    virtuals = {}
    virtual_parents = {}
    dependency_providers = {}
    pending_virtual = None
    current_package = None
    for line in output.splitlines():
        match = re.match(r'^\s*(\|?)(?:Pre)?Depends:\s*(?:<)?([^\s>:]+)', line)
        if match:
            name = match.group(2)
            names.add(name)
            pending_virtual = None
            if '<' in line:
                # A leading "|" identifies a possible alternative, not proof
                # that the arm is unused.  In particular, apt-cache prints it
                # for an alternative satisfied by an already-installed
                # concrete provider which apt-get need not put in its
                # transaction.  Retain every evidenced provider; only a
                # providerless alternative may safely be omitted.
                virtuals[name] = bool(match.group(1))
                virtual_parents.setdefault(name, set()).add(current_package)
                pending_virtual = name
            continue
        # apt-cache lists the concrete candidates for a virtual dependency as
        # further-indented lines immediately below that dependency.  Retain
        # all of them: this deliberately over-approximates unselected recursive
        # branches and prevents those branches from becoming false ambiguity.
        provider = re.match(r'^\s{4,}([^\s<]+)\s*$', line)
        if pending_virtual and provider:
            dependency_providers.setdefault(pending_virtual, set()).add(provider.group(1).split(':')[0])
        elif line.strip():
            pending_virtual = None
        if line and not line[0].isspace():
            current_package = line.split(':')[0]
    providers = installed_package_providers()
    for virtual, concrete in dependency_providers.items():
        providers.setdefault(virtual, set()).update(concrete)
    if transaction_names:
        candidate_output = subprocess.check_output([
            'apt-cache', *options, 'show', '--no-all-versions', *sorted(transaction_names),
        ], env={**os.environ, 'LC_ALL': 'C'}, text=True, timeout=30)
        for virtual, concrete in package_providers(candidate_output).items():
            providers.setdefault(virtual, set()).update(concrete)
    for virtual, is_alternative in virtuals.items():
        concrete = providers.get(virtual)
        if not concrete:
            # A transaction row for some other package says nothing about a
            # mandatory unresolved virtual edge.  Fail closed unless APT
            # marked this as an alternative for which no concrete provider is
            # installed or selected.
            # The recursive listing includes dependency edges from candidate
            # versions of packages that merely happen to be installed.  Those
            # edges are not selected by this transaction.  Already-satisfied
            # virtual edges are evidenced by installed_package_providers()
            # above; only roots and concrete transaction selections can make a
            # still-providerless edge authoritative here.
            relevant = set(packages) | transaction_names
            parents = virtual_parents.get(virtual, {None})
            if not is_alternative and (None in parents or parents & relevant):
                raise ValueError('ambiguous-virtual-dependency')
            continue
        names.update(concrete)
    return names


def effective_sources_supported():
    # Query ONLY public path/boolean settings, not full apt-config output,
    # proxies, authentication or environment contents.
    if os.environ.get('APT_CONFIG'):
        return False
    keys = {'ROOT':'Dir', 'ETC':'Dir::Etc', 'MAIN':'Dir::Etc::sourcelist',
            'PARTS':'Dir::Etc::sourceparts', 'TRUST':'Dir::Etc::trusted',
            'TRUST_PARTS':'Dir::Etc::trustedparts', 'ROOTDIR':'RootDir',
            'CHECK_DATE':'Acquire::Check-Date', 'VALID_UNTIL':'Acquire::Check-Valid-Until',
            'UNAUTH':'APT::Get::AllowUnauthenticated', 'INSECURE':'Acquire::AllowInsecureRepositories',
            'WEAK':'Acquire::AllowWeakRepositories', 'DOWNGRADE':'Acquire::AllowDowngradeToInsecureRepositories'}
    args = ['apt-config', 'shell']
    for tag, key in keys.items():
        args.extend([tag, key])
    output = subprocess.check_output(args, stderr=subprocess.DEVNULL, text=True, timeout=3)
    if len(output) > 8192:
        return False
    values = {}
    for token in shlex.split(output):
        tag, sep, value = token.partition('=')
        if not sep or tag not in keys or tag in values:
            return False
        values[tag] = value
    for tag in ('CHECK_DATE', 'VALID_UNTIL'):
        if tag in values and values[tag].lower() not in ('true', 'yes', '1'):
            raise ValueError('unsafe-effective-apt-security')
    for tag in ('UNAUTH', 'INSECURE', 'WEAK', 'DOWNGRADE'):
        if tag in values and values[tag].lower() not in ('false', 'no', '0'):
            raise ValueError('unsafe-effective-apt-security')
    paths = {'ROOT':{'/'}, 'ETC':{'etc/apt','/etc/apt'},
             'MAIN':{'sources.list','/etc/apt/sources.list'},
             'PARTS':{'sources.list.d','/etc/apt/sources.list.d'},
             'TRUST':{'trusted.gpg','/etc/apt/trusted.gpg'},
             'TRUST_PARTS':{'trusted.gpg.d','/etc/apt/trusted.gpg.d'}}
    return values.get('ROOTDIR','') in ('','/') and all(
        tag in values and values[tag].rstrip('/') in {value.rstrip('/') for value in allowed}
        for tag, allowed in paths.items())


def required(browser):
    text = (ROOT / 'scripts/common-functions.sh').read_text()
    packages = set()
    for label in ('CANVAS_NATIVE_DEPS', 'playwright_deps', 'original_deps'):
        matches = re.findall(r'(?m)^\s*(?:local )?' + label + r'=\(\s*\n([^)]*)\)', text)
        if len(matches) != 1:
            raise ValueError('repository-package-contract')
        names = shlex.split(matches[0], comments=True)
        if not names or any(not re.fullmatch('[a-z0-9][a-z0-9+.-]*', name) for name in names):
            raise ValueError('repository-package-contract')
        packages.update(names)
    output = subprocess.check_output(['node', str(ROOT / 'scripts/ci/mirror-browser-packages.cjs'), str(ROOT), browser], timeout=10)
    declaration = json.loads(output)
    packages.update(declaration['packages'])
    return sorted(packages)


def legacy_archive_preflight(browser, deadline_ms):
    """Fail when required acquisition has no configured, acquired Ubuntu index."""
    remaining = deadline_ms - (time.monotonic_ns() // 1000000)
    if os.geteuid() != 0 or not (0 < remaining <= 595000):
        print('APT-MIRROR legacy-preflight=unknown reason=guard', flush=True)
        return 64
    installed = installed_package_providers()
    missing = [package for package in required(browser) if package not in installed]
    if not missing:
        print('APT-MIRROR legacy-preflight=not-required installed=all', flush=True)
        return 0
    for package in missing:
        print('Required OS package is not installed: ' + package, flush=True)
    # The caller has completed strict authenticated apt-get update. IndexTargets
    # describes enabled acquired indices, unlike source text or stale list files.
    output = subprocess.check_output([
        'apt-get', 'indextargets', '--format', '$(ORIGIN)|$(IDENTIFIER)',
    ], env={**os.environ, 'LC_ALL': 'C'}, text=True,
       timeout=max(1, min(30, remaining / 1000)))
    if len(output) > 262144:
        print('APT-MIRROR legacy-preflight=unknown reason=index-evidence-bound', flush=True)
        return 64
    rows = [line.split('|') for line in output.splitlines()]
    if any(row == ['Ubuntu', 'Packages'] for row in rows):
        print('APT-MIRROR legacy-preflight=usable-ubuntu-index', flush=True)
        return 0
    print('APT-MIRROR runner-setup archive-unavailable stage=legacy-ubuntu-index-preflight '
          'evidence=required-packages-missing-and-no-acquired-ubuntu-package-index', flush=True)
    return 79


def apt_options():
    return ['-o', 'APT::Update::Error-Mode=any', '-o', 'Acquire::Retries=1',
            '-o', 'Acquire::http::Timeout=15', '-o', 'Acquire::https::Timeout=15',
            '-o', 'Acquire::ForceIPv4=true', '-o', 'APT::Get::AllowUnauthenticated=false',
            '-o', 'Acquire::AllowInsecureRepositories=false', '-o', 'Acquire::AllowWeakRepositories=false',
            '-o', 'Acquire::AllowDowngradeToInsecureRepositories=false',
            '-o', 'Acquire::Check-Date=true', '-o', 'Acquire::Check-Valid-Until=true']


def copy_sources(etc, destination, sources, mirrors, omit_unrelated_microsoft=False):
    parts = destination / 'sources.list.d'
    parts.mkdir(mode=0o755, exist_ok=True)
    for path in sorted((etc / 'sources.list.d').iterdir()):
        if path.suffix not in ('.list', '.sources'):
            continue
        text = read_public(path, 16384)
        if omit_unrelated_microsoft and unrelated_microsoft_source(text):
            print('APT-MIRROR source=microsoft-ubuntu-26.04-prod role=excluded-from-private-resolution', flush=True)
            continue
        for uri in re.findall(r'https?://[^\s\]]+', text):
            value = urlsplit(uri)
            if value.username or value.password or value.query or value.fragment:
                raise ValueError('nonpublic-source')
        target = parts / path.name
        target.write_text(sources if path.name == 'ubuntu.sources' else text)
        target.chmod(0o644)
    (destination / 'mirrors.txt').write_text(mirrors)
    (destination / 'mirrors.txt').chmod(0o644)
    (destination / 'lists').mkdir(mode=0o755, exist_ok=True)
    return ['-o', 'Dir::Etc::sourceparts=' + str(parts), '-o', 'Dir::State::lists=' + str(destination / 'lists')]


def transaction(options, packages):
    output = subprocess.check_output(['apt-get', *options, '--simulate', '--no-install-recommends', 'install', *packages],
                                     env={**os.environ, 'LC_ALL': 'C'}, text=True, timeout=30)
    return [line for line in output.splitlines() if line.startswith(('Inst ', 'Conf ', 'Remv '))]


def retry_evidence(code, text, first_uri=FIRST):
    """Attempt-local evidence for a narrowly scoped budget policy.
    Get proves a package transfer began, NOT the current outstanding origin.
    Call only after signed update and resolver success and owned-child cleanup.
    """
    if first_uri not in OBSERVED_FIRSTS:
        return False, 'unrecognized-first-source'
    first_host = urlsplit(first_uri).hostname
    if code not in (100, 124):
        return False, 'unsupported-native-exit'
    if re.search(r'(?i)(NO_PUBKEY|not signed|invalid signature|signatures could not be verified|hash sum mismatch|unexpected size|malformed entry|unmet dependencies|release file.*expired|not valid yet|does not have a release file)', text):
        return False, 'signature-or-contract-failure'
    if re.search(r'(?i)(waiting for .*lock|could not get lock|unable to acquire .*lock|dpkg was interrupted)', text):
        return False, 'lock-or-dpkg-owner'
    failures = re.findall(r'Failed to fetch (\S+)', text)
    for uri in failures:
        value = urlsplit(uri)
        if (value.scheme != 'http' or value.hostname != first_host
                or value.port is not None or value.username or value.password or value.query or value.fragment
                or not value.path.startswith('/ubuntu/pool/') or '..' in value.path.split('/')):
            return False, 'other-or-unknown-failed-origin'
    package_started = False
    for kind, uri, detail in re.findall(r'(?m)^(Get|Ign|Err|Hit):\d+\s+(\S+)\s+([^\n]+)', text):
        if uri == 'file:/etc/apt/apt-mirrors.txt' and re.fullmatch(r'Mirrorlist \[\d+ B\]', detail):
            continue
        value = urlsplit(uri)
        if (value.scheme != 'http' or value.hostname != first_host
                or value.path != '/ubuntu' or value.port is not None or value.username
                or value.password or value.query or value.fragment):
            return False, 'mixed-or-unidentified-acquisition-origin'
        if kind == 'Get' and re.fullmatch(
                r'resolute(?:-updates|-backports)?/(?:main|restricted|universe|multiverse) '
                r'(?:amd64|amd64v3|all) [a-z0-9][a-z0-9+.-]*(?::(?:amd64|amd64v3|all))? '
                r'(?:amd64|amd64v3|all) [^\s]+ \[\d+(?:[.,]\d+)? (?:B|kB|MB|GB)\]', detail):
            package_started = True
    if code == 124:
        if re.search(r'(?m)^E:', text):
            return False, 'explicit-apt-error-before-timeout'
        if not package_started:
            return False, 'package-download-start-unobserved'
        return True, 'first-download-budget-policy-not-current-owner'
    if not failures:
        return False, 'target-fetch-failure-unobserved'
    return True, 'target-pool-native-fetch-failure'


def archive_unavailable_evidence(stage, code, text, required_candidates_available=False):
    """Confirm that the configured archive fallback explicitly refused service.

    This is deliberately narrower than retry eligibility. A timeout, an APT
    contract/security error, or an error from another source remains an
    ordinary acquisition failure because none proves archive unavailability.
    """
    if stage not in ('retry-update', 'download-retry') or code != 100:
        return False
    if re.search(
            r'(?i)(timed out|timeout|NO_PUBKEY|not signed|invalid signature|'
            r'signatures could not be verified|hash sum mismatch|unexpected size|'
            r'malformed entry|unmet dependencies|release file.*(?:expired|not valid yet)|'
            r'does not have a release file|401\s+Unauthorized|403\s+Forbidden|'
            r'could not get lock|unable to acquire .*lock|dpkg was interrupted)', text):
        return False
    failures = []
    for line in text.splitlines():
        match = re.match(r'^(?:Err:\d+\s+|E: Failed to fetch\s+)(\S+)', line)
        if match:
            failures.append(match.group(1))
    archive_failure = any(uri.startswith('https://archive.ubuntu.com/ubuntu')
                          for uri in failures)
    private_mirror_failure = re.compile(
        r'^mirror\+file:/tmp/outliner-apt-[a-z0-9_]+/mirrors\.txt/'
        r'dists/resolute(?:-updates|-backports)?/InRelease$')
    if (not archive_failure or any(
            not uri.startswith('https://archive.ubuntu.com/ubuntu')
            and private_mirror_failure.fullmatch(uri) is None
            for uri in failures)):
        return False
    # A failed optional pocket does not prove that required-package sources
    # are unavailable. Fresh fallback runs expose acquired base/update package
    # indexes in native APT output; preserve the strict update failure without
    # upgrading that partial result to a confirmed archive outage.
    usable_suites = set(re.findall(
        r'(?m)^(?:Get|Hit):\d+\s+https://archive\.ubuntu\.com/ubuntu\s+'
        r'(resolute(?:-updates)?)\s+InRelease(?:\s|$)', text))
    if required_candidates_available and {'resolute', 'resolute-updates'} <= usable_suites:
        return False
    # Require a definite server-side refusal in native APT output. APT retains
    # an HTTP proxy's arbitrary reason phrase, so the native "Invalid response
    # from proxy" grammar is authoritative for its 502/503 status code.
    # DNS and connectivity errors can be runner-local and remain unknown.
    return re.search(
        r'(?i)(?:\b502\s+Bad Gateway\b|\b503\s+Service Unavailable\b|'
        r'Invalid response from proxy: HTTP/1\.[01] 50[23]\b)', text) is not None


def pipeline(run, resolve, options, packages, remaining, make_retry, stage_prefix=''):
    # run is the bounded root supervisor. No phase-specific short deadline for dpkg.
    status = run(stage_prefix + 'update', ['apt-get', *options, 'update'], remaining())
    if status:
        return status
    expected = resolve(options, packages)
    first = min(FIRST_SECONDS, (remaining() - RESERVE_SECONDS) / 2)
    if first <= 0:
        return 124
    status = run(stage_prefix + 'download-first', ['apt-get', *options, '--download-only', '--yes', '--no-install-recommends', 'install', *packages], first)
    if status:
        if status not in (100, 124):
            return status
        retry = make_retry(status)
        if retry is None:
            return status
        retry_time = min(RETRY_SECONDS, remaining() - RESERVE_SECONDS)
        if retry_time <= 0:
            return 124
        start_retry = time.monotonic()
        status = run(stage_prefix + 'retry-update', ['apt-get', *retry, 'update'], retry_time)
        if status:
            return status
        if resolve(retry, packages) != expected:
            return 64
        retry_time = min(retry_time - (time.monotonic() - start_retry), remaining() - RESERVE_SECONDS)
        if retry_time <= 0:
            return 124
        status = run(stage_prefix + 'download-retry', ['apt-get', *retry, '--download-only', '--yes', '--no-install-recommends', 'install', *packages], retry_time)
        if status:
            return status
        options = retry
    if resolve(options, packages) != expected:
        return 64
    return run(stage_prefix + 'install-no-download', ['apt-get', *options, '--no-download', '--yes', '--no-install-recommends', 'install', *packages], remaining(), allow_dpkg_mutation=True)


def main(browser, deadline_ms, etc=Path('/etc/apt')):
    try:
        sources, mirrors, plan = profile(etc)
    except (OSError, ValueError) as error:
        supported_reasons = {'unsupported-ranked-mirror-metadata', 'not-observed-ranked-pool-with-existing-next-candidate', 'unsupported-deb822-or-folding', 'unsupported-ubuntu-source-contract', 'unsupported-suite-source-layout', 'incomplete-source-layout', 'weakened-source-trust', 'weakened-source-validity', 'duplicate-or-unknown-ubuntu-source'}
        if isinstance(error, ValueError) and str(error) in {'weakened-source-trust', 'weakened-source-validity', 'unsupported-source-security-override', 'nonpublic-source'}:
            print('APT-MIRROR unsafe source; refusing acquisition', flush=True)
            return 64
        reason = str(error) if isinstance(error, ValueError) and str(error) in supported_reasons else 'unsupported-or-unreadable'
        print('APT-MIRROR profile=unsupported reason=' + reason + '; preserving existing setup', flush=True)
        return UNSUPPORTED
    if os.geteuid() != 0:
        print('APT-MIRROR guard=refused reason=requires-root', flush=True)
        return 64
    guard_remaining = deadline_ms - (time.monotonic_ns() // 1000000)
    if not (0 < guard_remaining <= 595000):
        reason = 'deadline-expired' if guard_remaining <= 0 else 'deadline-out-of-range'
        print('APT-MIRROR guard=refused reason=' + reason, flush=True)
        return 64
    if not effective_sources_supported():
        print('APT-MIRROR effective source layout unsupported; preserving existing setup', flush=True)
        return UNSUPPORTED
    print('APT-MIRROR profile=' + plan['profile'] + ' first-max=150s retry-max=270s reserve=120s aggregate=600s', flush=True)
    packages = required(browser)
    def remaining():
        return max(0, (deadline_ms - time.monotonic_ns() / 1000000) / 1000 - 1.7)
    temp = tempfile.mkdtemp(prefix='outliner-apt-')
    result = 125
    try:
        directory = Path(temp)
        directory.chmod(0o755)
        stage_logs = {}
        fallback_options = None
        microsoft_independence_candidate = has_unrelated_microsoft_source(etc)
        initial_options = apt_options()
        before_dpkg = hashlib.sha256(Path('/var/lib/dpkg/status').read_bytes()).hexdigest()
        print('APT-MIRROR dpkg-before=' + before_dpkg, flush=True)
        def run(stage, argv, seconds, *, allow_dpkg_mutation=False):
            print('APT-MIRROR stage=' + stage + ' started=' + str(time.time()) + ' budget=' + str(round(seconds, 2)), flush=True)
            log = directory / (stage + '.log')
            if log.exists():
                raise ValueError('stage-evidence-reuse')
            code = supervise(argv, seconds, log)
            after_dpkg = hashlib.sha256(Path('/var/lib/dpkg/status').read_bytes()).hexdigest()
            print('APT-MIRROR dpkg-after-stage=' + stage + ' hash=' + after_dpkg, flush=True)
            if code != 125 and not allow_dpkg_mutation and after_dpkg != before_dpkg:
                code = 64
            # APT already logs public acquisition evidence in the legacy path.
            # Keep bounded output for diagnosis; no environment/config dump.
            data = b''
            complete = False
            if log.is_file():
                with log.open('rb') as stream:
                    data = stream.read(262144)
                complete = log.stat().st_size <= 262144
            stage_logs[stage] = {'path': log, 'code': code, 'complete': complete}
            sys.stdout.buffer.write(data);sys.stdout.flush()
            print('APT-MIRROR stage=' + stage + ' exit=' + str(code) + ' ended=' + str(time.time()), flush=True)
            return code
        def retry(code, omit_microsoft=False, stage_prefix=''):
            nonlocal fallback_options
            evidence = stage_logs.get(stage_prefix + 'download-first')
            if not evidence or evidence['code'] != code or not evidence['complete']:
                print('APT-MIRROR fallback-refused reason=incomplete-download-first-evidence', flush=True)
                return None
            text = evidence['path'].read_text(errors='replace')
            eligible, reason = retry_evidence(code, text, plan['first_uri'])
            print('APT-MIRROR retry-evidence=' + reason, flush=True)
            if not eligible:
                return None
            # Use a fresh private copy. Never overwrite the image mirror/source files.
            actual = plan['ubuntu_sources'].replace('/tmp/outliner-apt-' + 'a' * 32 + '/mirrors.txt', str(directory / 'mirrors.txt'))
            fallback_options = [*apt_options(), *copy_sources(
                etc, directory, actual, plan['private_mirrorlist'], omit_microsoft)]
            return fallback_options
        result = pipeline(run, transaction, initial_options, packages, remaining, retry)
        if result:
            for fallback_stage in ('retry-update', 'download-retry'):
                evidence = stage_logs.get(fallback_stage)
                required_candidates_available = False
                if fallback_stage == 'retry-update' and fallback_options is not None:
                    try:
                        required_candidates_available = bool(transaction(fallback_options, packages))
                    except subprocess.SubprocessError:
                        pass
                if (evidence and evidence['complete']
                        and archive_unavailable_evidence(
                            fallback_stage, evidence['code'],
                            evidence['path'].read_text(errors='replace'),
                            required_candidates_available)):
                    print('APT-MIRROR runner-setup archive-unavailable stage=' +
                          fallback_stage +
                          ' evidence=primary-transport-and-fallback-service-unavailable',
                          flush=True)
                    break
        update_evidence = stage_logs.get('update')
        if (result and microsoft_independence_candidate and update_evidence
                and update_evidence['complete'] and microsoft_403_only(
                    update_evidence['path'].read_text(errors='replace'))):
            print('APT-MIRROR proof=microsoft-source-independence status=started trigger=observed-403', flush=True)
            actual = plan['ubuntu_sources'].replace('/tmp/outliner-apt-' + 'a' * 32 + '/mirrors.txt', str(directory / 'mirrors.txt'))
            private_options = [*apt_options(), *copy_sources(
                etc, directory, actual, plan['private_mirrorlist'], True)]
            catalog = microsoft_catalog_packages(directory, participating_architectures())
            def resolve_without_microsoft(options, required_packages):
                try:
                    rows = transaction(options, required_packages)
                except subprocess.TimeoutExpired:
                    print('APT-MIRROR proof=microsoft-source-independence phase=native-simulation reason=timeout', flush=True)
                    raise
                except subprocess.CalledProcessError as error:
                    code = error.returncode if isinstance(error.returncode, int) and 0 <= error.returncode <= 255 else 'other'
                    print('APT-MIRROR proof=microsoft-source-independence phase=native-simulation reason=native-exit code=' + str(code), flush=True)
                    raise
                try:
                    closure = dependency_closure_names(options, required_packages, rows)
                except ValueError as error:
                    reason = 'ambiguous-virtual' if str(error) == 'ambiguous-virtual-dependency' else 'invalid-evidence'
                    print('APT-MIRROR proof=microsoft-source-independence phase=provider-closure reason=' + reason, flush=True)
                    raise
                except subprocess.TimeoutExpired:
                    print('APT-MIRROR proof=microsoft-source-independence phase=provider-closure reason=timeout', flush=True)
                    raise
                except subprocess.CalledProcessError as error:
                    code = error.returncode if isinstance(error.returncode, int) and 0 <= error.returncode <= 255 else 'other'
                    print('APT-MIRROR proof=microsoft-source-independence phase=provider-closure reason=native-exit code=' + str(code), flush=True)
                    raise
                overlap = closure & catalog
                if overlap:
                    print('APT-MIRROR proof=microsoft-source-independence phase=overlap-verdict result=required-package-overlap', flush=True)
                    print('APT-MIRROR proof=microsoft-source-independence status=failed reason=required-package-overlap', flush=True)
                    raise ValueError('microsoft-source-required')
                print('APT-MIRROR proof=microsoft-source-independence phase=overlap-verdict result=independent', flush=True)
                return rows
            result = pipeline(run, resolve_without_microsoft, private_options, packages,
                              remaining, lambda code: retry(code, True, 'independence-'), 'independence-')
            print('APT-MIRROR proof=microsoft-source-independence status=' +
                  ('established' if result == 0 else 'failed'), flush=True)
        return result
    finally:
        if result != 125:
            shutil.rmtree(temp)
        else:
            print('APT-MIRROR cleanup=uncertain; own temporary evidence retained', flush=True)


if __name__ == '__main__':
    import sys
    parser = argparse.ArgumentParser()
    parser.add_argument('--browser', choices=('chromium', 'firefox'), required=True)
    parser.add_argument('--deadline-ms', type=int, required=True, help='Linux CLOCK_MONOTONIC deadline in milliseconds')
    parser.add_argument('--legacy-preflight', action='store_true')
    args = parser.parse_args()
    try:
        operation = legacy_archive_preflight if args.legacy_preflight else main
        raise SystemExit(operation(args.browser, args.deadline_ms))
    except (OSError, ValueError, subprocess.SubprocessError, KeyError):
        print('APT-MIRROR contract/setup failure; no retry', flush=True)
        raise SystemExit(64)
