#!/usr/bin/env python3
"""Bounded file-presence observations, not proof of JAR validity or download time."""
from datetime import datetime, timezone
import itertools
import json
import os
from pathlib import Path
import sys
import time

OUTPUT = Path('job_logs/pilot-startup-observation.json')
PREFIXES = {'firestore': 'cloud-firestore-emulator-v', 'storage': 'cloud-storage-rules-runtime-v'}


def snapshot():
    override = os.environ.get('FIREBASE_EMULATORS_PATH')
    cache = Path(override) if override else Path.home() / '.cache/firebase/emulators'
    result = dict(cacheSource='FIREBASE_EMULATORS_PATH' if override else 'HOME/.cache/firebase/emulators',
                  homeIsGithubHome=str(Path.home()) == '/github/home',
                  directoryPresent=False, scanComplete=False,
                  files={name: dict(count=0, bytes=0) for name in PREFIXES})
    try:
        with os.scandir(cache) as entries:
            result['directoryPresent'] = True
            for index, entry in enumerate(itertools.islice(entries, 257)):
                if index == 256:
                    break
                for name, prefix in PREFIXES.items():
                    if entry.name.startswith(prefix) and entry.name.endswith('.jar') and entry.is_file(follow_symlinks=False):
                        result['files'][name]['count'] += 1
                        result['files'][name]['bytes'] += entry.stat(follow_symlinks=False).st_size
            else:
                result['scanComplete'] = True
    except FileNotFoundError:
        result['scanComplete'] = not result['directoryPresent']
    except OSError:
        pass  # Explicit incomplete observation; never retain exception/path text.
    return result


def observe(phase):
    stamp = datetime.now(timezone.utc).isoformat()
    clock = time.monotonic()
    if phase == 'before':
        record = dict(startupStartedAt=stamp, startupMonotonicStart=clock, before=snapshot())
    elif phase == 'after':
        record = json.loads(OUTPUT.read_text())
        record.update(startupObservedEndAt=stamp,
                      startupIntervalSeconds=round(clock - record['startupMonotonicStart'], 3), after=snapshot())
        del record['startupMonotonicStart']
    else:
        raise ValueError('Unknown observation phase')
    OUTPUT.parent.mkdir(exist_ok=True)
    OUTPUT.write_text(json.dumps(record, indent=2) + '\n')


if __name__ == '__main__':
    observe(sys.argv[1])
