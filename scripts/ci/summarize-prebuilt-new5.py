#!/usr/bin/env python3
"""Join locally downloaded allowlisted artifacts with GitHub job metadata."""
import argparse
from datetime import datetime
import json
from pathlib import Path


def elapsed(start, end):
    value = (datetime.fromisoformat(end.replace('Z', '+00:00'))
             - datetime.fromisoformat(start.replace('Z', '+00:00'))).total_seconds()
    if value < 0:
        raise ValueError('Invalid timestamp order')
    return round(value, 3)


def summarize(jobs, artifacts, expected):
    rows = []
    measurements = []
    for variant in ('baseline', 'candidate'):
        selected = [j for j in jobs['jobs'] if j['name'] == 'prebuilt-new5-' + variant]
        if len(selected) != 1:
            raise ValueError('Need exactly one job per variant from the same run attempt')
        job = selected[0]
        files = list(artifacts.glob(f'prebuilt-new5-{variant}-*/pilot-measurement.json'))
        row = dict(variant=variant, jobId=job['id'], conclusion=job['conclusion'],
                   status='unsuccessful-measurement', jobStartedAt=job['started_at'])
        if job.get('completed_at'):
            row['jobSecondsIncludingPullAndPostActions'] = elapsed(job['started_at'], job['completed_at'])
        if len(files) == 1:
            record = json.loads(files[0].read_text())
            if (str(job['run_id']) != record['runId'] or job['head_sha'] != record['sourceCommit']
                    or str(job['run_attempt']) != record['runAttempt'] or record['variant'] != variant):
                raise ValueError('Artifact/job provenance mismatch')
            measurements.append(record)
            row['measurement'] = record
            row['jobToFirstStepSeconds'] = elapsed(job['started_at'], record['firstStepObservedAt'])
            row['jobToResultSeconds'] = elapsed(job['started_at'], record['resultRecordedAt'])
            if record.get('actualFirstTestStartedAt'):
                row['jobToActualFirstTestSeconds'] = elapsed(job['started_at'], record['actualFirstTestStartedAt'])
            hits = record['cacheHits']
            keys = ['PILOT_NPM_HIT', 'PILOT_TOOLS_HIT'] + (['PILOT_BROWSER_HIT'] if variant == 'baseline' else [])
            matched = all(hits[k] == 'true' for k in keys) if expected == 'warm' else all(hits[k] != 'true' for k in keys)
            if job['conclusion'] == 'success' and record['status'] == 'passed' and matched:
                row['status'] = 'passed'
        rows.append(row)
    equivalent = (len(measurements) == 2 and all(measurements[0].get(key) is not None and measurements[0].get(key) == measurements[1].get(key)
                  for key in ('sourceCommit', 'lockfiles', 'runId', 'runAttempt', 'cacheNamespace', 'collectionDigest'))
                  and all(measurements[0].get('runtime', {}).get(key) is not None and measurements[0].get('runtime', {}).get(key) == measurements[1].get('runtime', {}).get(key)
                          for key in ('node', 'playwrightVersion', 'browserVersion', 'chromiumRevision')))
    return dict(preliminary=True, expectedCacheState=expected, comparable=equivalent and all(
        row['status'] == 'passed' for row in rows), jobs=rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--jobs', type=Path, required=True)
    parser.add_argument('--artifacts', type=Path, required=True)
    parser.add_argument('--expect', choices=['cold', 'warm'], required=True)
    args = parser.parse_args()
    result = summarize(json.loads(args.jobs.read_text()), args.artifacts, args.expect)
    print(json.dumps(result, indent=2))
    raise SystemExit(0 if result['comparable'] else 1)
