"""Local-only mirror failover candidate; never executes APT or edits host files.
Supported shape must be observed on the real runner before integration. The
synthetic sequence models download-only attempts followed by exactly one install.
"""
import re
from urllib.parse import urlsplit

FIRST = 'http://us-east-2.ec2.archive.ubuntu.com/ubuntu/'
# Exact declarations from the pinned Azure/east image script and hosted west
# capture 48998529581/1. See docs/ubuntu-ranked-source-evidence.md; no regional inference.
OBSERVED_FIRSTS = {
    FIRST: 'ec2-resolute-priority1',
    'http://azure.archive.ubuntu.com/ubuntu/': 'azure-resolute-priority1',
    'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/': 'west-resolute-priority1',
}
NEXT = {'https://archive.ubuntu.com/ubuntu/', 'https://security.ubuntu.com/ubuntu/'}
ARCHIVE_SUITES = {'resolute', 'resolute-updates', 'resolute-backports'}
COMPONENTS = {'main', 'restricted', 'universe', 'multiverse'}
MIRROR_URI = 'mirror+file:/etc/apt/apt-mirrors.txt'


def reject_unsafe_source_metadata(text):
    """Reject explicit trust relaxations before structural Deb822 parsing.

    A malformed earlier paragraph must not prevent inspection of a later,
    independently parseable security field. APT field names are case-insensitive
    and whitespace after the colon is optional. Empty/folded security values
    are refused conservatively instead of entering legacy acquisition.
    """
    seen_signed_by = False
    for line in text.splitlines():
        if not line.strip():
            seen_signed_by = False
            continue
        match = re.fullmatch(r'([A-Za-z-]+):[ \t]*(.*)', line)
        if not match:
            continue
        key, value = match[1].lower(), match[2].strip().lower()
        if key == 'signed-by':
            # Native APT accepts duplicates and uses the last field's keyring.
            if seen_signed_by:
                raise ValueError('unsupported-source-security-override')
            seen_signed_by = True
        if key == 'trusted' and value not in ('no', 'false', '0'):
            raise ValueError('weakened-source-trust')
        if key in ('check-date', 'check-valid-until') and value not in ('yes', 'true', '1'):
            raise ValueError('weakened-source-validity')
        if key.startswith(('allow-', 'valid-until-')):
            raise ValueError('unsupported-source-security-override')


def parse_mirrors(text):
    if len(text.encode()) > 4096:
        raise ValueError('mirrorlist-bound')
    entries = []
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        tokens = line.split()
        if len(tokens) != 2 or tokens[1] != 'priority:' + str(len(entries) + 1):
            raise ValueError('unsupported-ranked-mirror-metadata')
        entries.append(tokens[0])
    if (len(entries) != 3 or entries[0] not in OBSERVED_FIRSTS
            or entries[1:] != ['https://archive.ubuntu.com/ubuntu/', 'https://security.ubuntu.com/ubuntu/']):
        raise ValueError('not-observed-ranked-pool-with-existing-next-candidate')
    return entries


def source_fields(block):
    reject_unsafe_source_metadata(block)
    fields = {}
    for line in block.splitlines():
        if not line.strip() or line.startswith('#'):
            continue
        match = re.fullmatch(r'([A-Za-z-]+):[ \t]+([^\n]+)', line)
        if not match or match[1] in fields:
            raise ValueError('unsupported-deb822-or-folding')
        fields[match[1]] = match[2].strip()
    return fields


def fallback_plan(sources, mirrors, failed_uri, native_exit, remaining_ms, nonce, failure_kind):
    if len(sources.encode()) > 16384 or not re.fullmatch('[a-f0-9]{32}', nonce):
        raise ValueError('scope-bound')
    reject_unsafe_source_metadata(sources)
    entries = parse_mirrors(mirrors)
    first_host = urlsplit(entries[0]).hostname
    failed = urlsplit(failed_uri)
    if (failed.scheme != 'http' or failed.hostname != first_host
            or failed.port is not None or failed.username or failed.password or failed.query or failed.fragment
            or not failed.path.startswith('/ubuntu/pool/') or '..' in failed.path.split('/')):
        raise ValueError('not-the-configured-first-package-pool')
    if failure_kind not in ('transport-error', 'inactivity-timeout'):
        raise ValueError('not-a-confirmed-transport-failure')
    if native_exit not in (100, 124) or type(native_exit) is not int:
        raise ValueError('not-a-download-acquisition-failure')
    if type(remaining_ms) is not int or remaining_ms <= 5000 or remaining_ms > 595000:
        raise ValueError('no-original-budget-for-retry')
    blocks = re.split(r'(\n[ \t]*\n)', sources)
    replaced = 0
    security = 0
    private = '/tmp/outliner-apt-' + nonce
    parsed_blocks = []
    for i in range(0, len(blocks), 2):
        fields = source_fields(blocks[i])
        if not fields:
            continue
        parsed_blocks.append((i, fields))
    for i, fields in parsed_blocks:
        if fields.get('Types') != 'deb' or fields.get('Signed-By') != '/usr/share/keyrings/ubuntu-archive-keyring.gpg':
            raise ValueError('unsupported-ubuntu-source-contract')
        if set(fields.get('Components', '').split()) != COMPONENTS:
            raise ValueError('incomplete-component-set')
        suites = set(fields.get('Suites', '').split())
        if suites == ARCHIVE_SUITES and fields.get('URIs') == MIRROR_URI:
            blocks[i], count = re.subn(r'(?m)^URIs:[ \t]+' + re.escape(MIRROR_URI) + r'[ \t]*$',
                                      'URIs: mirror+file:' + private + '/mirrors.txt', blocks[i])
            if count != 1:
                raise ValueError('ambiguous-source-uri')
            replaced += 1
        elif suites == {'resolute-security'} and fields.get('URIs') in (MIRROR_URI,
                'http://security.ubuntu.com/ubuntu', 'http://security.ubuntu.com/ubuntu/',
                'https://security.ubuntu.com/ubuntu', 'https://security.ubuntu.com/ubuntu/'):
            security += 1  # Entire original security paragraph remains byte-identical.
        else:
            raise ValueError('unsupported-suite-source-layout')
    if replaced != 1 or security != 1:
        raise ValueError('incomplete-source-layout')
    return {'first_uri': entries[0], 'profile': OBSERVED_FIRSTS[entries[0]], 'ubuntu_sources': ''.join(blocks), 'private_mirrorlist': entries[1] + '\tpriority:2\n',
            'private_directory': private, 'max_retry_count': 1, 'remaining_original_ms': remaining_ms,
            'signed_by_unchanged': True, 'dpkg_during_acquisition': False,
            'host_files_changed': False, 'ready_for_real_runner': False}


def sequence(download, install, make_retry, remaining):
    """Explicit offline adapters only. Real integration must additionally prove
    transport-failure classification and effective APT trust/resolver settings.
    No fresh budget is granted; callers own the original absolute deadline.
    """
    code = download(None, remaining())
    if code:
        retry = make_retry(code, remaining())  # raises on unsupported/no budget
        code = download(retry, remaining())
    if code:
        return code
    budget = remaining()
    if budget <= 0:
        return 124
    return install(no_download=True, remaining_ms=budget)  # Never retry or interrupt dpkg here.
