"""Read-only Linux TCP evidence for bootstrap images without iproute2/ss."""
from pathlib import Path
import re

PORTS = {7072, 7082, 7092}
LIMIT = 16 * 1024 * 1024
STATES = {f'{state:02X}' for state in range(1, 14)}


def parse_table(text, ipv6=False):
    lines = text.splitlines()
    header = ['sl', 'local_address', 'remote_address' if ipv6 else 'rem_address',
              'st', 'tx_queue', 'rx_queue', 'tr', 'tm->when', 'retrnsmt', 'uid', 'timeout', 'inode']
    if not lines or lines[0].split() != header:
        raise ValueError('Invalid Linux TCP table header')
    width = 32 if ipv6 else 8
    address = re.compile(r'[0-9A-Fa-f]{' + str(width) + r'}:[0-9A-Fa-f]{4}\Z')
    listeners = set()
    for line in lines[1:]:
        fields = line.split()
        if (len(fields) < 10 or not re.fullmatch(r'[0-9]+:', fields[0])
                or not address.fullmatch(fields[1]) or not address.fullmatch(fields[2])
                or fields[3] not in STATES
                or not re.fullmatch(r'[0-9A-Fa-f]{8}:[0-9A-Fa-f]{8}', fields[4])
                or not re.fullmatch(r'[0-9A-Fa-f]{2}:[0-9A-Fa-f]{8}', fields[5])
                or not re.fullmatch(r'[0-9A-Fa-f]{8}', fields[6])
                or any(not re.fullmatch(r'[0-9]+', field) for field in fields[7:10])):
            raise ValueError('Malformed Linux TCP table row')
        if fields[3] == '0A':
            listeners.add(int(fields[1].rsplit(':', 1)[1], 16))
    return listeners


def inspect(tcp=Path('/proc/net/tcp'), tcp6=Path('/proc/net/tcp6')):
    observed = set()
    for file, ipv6 in [(tcp, False), (tcp6, True)]:
        with file.open('r', encoding='ascii') as stream:
            text = stream.read(LIMIT + 1)
        if len(text) > LIMIT:
            raise ValueError('Linux TCP evidence exceeds inspection budget')
        observed.update(parse_table(text, ipv6))
    return observed & PORTS


if __name__ == '__main__':
    import sys
    try:
        if inspect():
            print('Legacy TCP listener detected', file=sys.stderr)
            sys.exit(1)
    except (OSError, ValueError, UnicodeError):
        print('Linux TCP listener inspection failed', file=sys.stderr)
        sys.exit(1)
