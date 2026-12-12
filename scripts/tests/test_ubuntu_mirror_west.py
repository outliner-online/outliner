"""Regressions derived from complete hosted west capture 48998529581/1."""
import importlib.util
import json
from pathlib import Path
import sys
import unittest

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'scripts/ci'))
from ubuntu_mirror_candidate import fallback_plan, MIRROR_URI
from ubuntu_mirror_download import retry_evidence

CAPTURE=json.loads((ROOT/'scripts/tests/fixtures/direct-runner-os/west-runner-capture.json').read_text())
FIRST='http://us-west-2.ec2.archive.ubuntu.com/ubuntu/'
SOURCES='\n\n'.join(
    'Types: '+row['types']+'\nURIs: '+' '.join(row['uris'])
    +'\nSuites: '+' '.join(row['suites'])
    +'\nComponents: '+' '.join(row['components'])
    +'\nSigned-By: '+row['signedBy'] for row in CAPTURE['sources']['observed'])+'\n'
MIRRORS=''.join(row['uri']+'\tpriority:'+row['priority']+'\n'
                for row in CAPTURE['mirrors']['observed'])

class WestHostedCapture(unittest.TestCase):
    def plan(self,**changes):
        values=dict(sources=SOURCES,mirrors=MIRRORS,
                    failed_uri=FIRST+'pool/main/l/lsof_1_amd64.deb',
                    native_exit=124,remaining_ms=200000,nonce='a'*32,
                    failure_kind='inactivity-timeout')
        values.update(changes)
        return fallback_plan(**values)

    def test_complete_current_capture_has_distinct_pr_merge_identity(self):
        self.assertEqual(CAPTURE['runner']['GITHUB_RUN_ID'],'48998529581')
        self.assertEqual(CAPTURE['runner']['GITHUB_RUN_ATTEMPT'],'1')
        self.assertEqual(CAPTURE['runner']['GITHUB_SHA'],'59184b703b6b1d383fb4141236a7eab7b6708d04')
        self.assertEqual(CAPTURE['sources']['withheld'],0)
        self.assertEqual(CAPTURE['mirrors']['withheld'],0)
        self.assertEqual(CAPTURE['mirrors']['observed'],[
            {'line':1,'uri':FIRST,'priority':'1'},
            {'line':2,'uri':'https://archive.ubuntu.com/ubuntu/','priority':'2'},
            {'line':3,'uri':'https://security.ubuntu.com/ubuntu/','priority':'3'},
        ])

    def test_exact_west_profile_preserves_signed_source_and_one_retry_contract(self):
        plan=self.plan()
        self.assertEqual(plan['first_uri'],FIRST)
        self.assertEqual(plan['profile'],'west-resolute-priority1')
        self.assertEqual(plan['private_mirrorlist'],'https://archive.ubuntu.com/ubuntu/\tpriority:2\n')
        self.assertEqual(plan['max_retry_count'],1)
        self.assertTrue(plan['signed_by_unchanged'])
        self.assertFalse(plan['host_files_changed'])
        self.assertEqual(plan['ubuntu_sources'].split('\n\n')[1],SOURCES.split('\n\n')[1])
        restored=plan['ubuntu_sources'].replace('mirror+file:/tmp/outliner-apt-'+'a'*32+'/mirrors.txt',MIRROR_URI)
        self.assertEqual(restored,SOURCES)

    def test_missing_unsuitable_or_reordered_candidates_remain_unsupported(self):
        cases=(MIRRORS.splitlines()[0]+'\n',
               MIRRORS.replace('https://archive.ubuntu.com/ubuntu/','https://security.ubuntu.com/ubuntu/'),
               MIRRORS.replace('priority:2','priority:4'),
               MIRRORS.replace('https://archive.ubuntu.com/ubuntu/','https://archive.ubuntu.com/other/'))
        for mirrors in cases:
            with self.subTest(mirrors=mirrors),self.assertRaises(ValueError):
                self.plan(mirrors=mirrors)

    def test_no_other_region_or_changed_source_trust_is_admitted(self):
        other=FIRST.replace('us-west-2','us-west-1')
        with self.assertRaises(ValueError):
            self.plan(mirrors=MIRRORS.replace(FIRST,other),failed_uri=other+'pool/main/l/lsof.deb')
        for field in ('Trusted: yes','Check-Valid-Until: no',
                      'Allow-Insecure: yes','signed-by: /tmp/other.gpg'):
            with self.subTest(field=field),self.assertRaises(ValueError):
                self.plan(sources=SOURCES.rstrip()+'\n'+field+'\n')

    def test_retry_evidence_binds_failure_to_the_captured_west_primary(self):
        failure='E: Failed to fetch '+FIRST+'pool/main/l/lsof.deb Connection timed out\n'
        started='Get:1 '+FIRST.rstrip('/')+' resolute/main amd64 lsof amd64 1.0 [11.5 MB]\n'
        self.assertTrue(retry_evidence(100,failure,FIRST)[0])
        self.assertTrue(retry_evidence(124,started,FIRST)[0])
        for first in ('http://us-east-2.ec2.archive.ubuntu.com/ubuntu/',
                      'http://azure.archive.ubuntu.com/ubuntu/'):
            self.assertFalse(retry_evidence(100,failure,first)[0])
            self.assertFalse(retry_evidence(100,failure.replace(FIRST,first),FIRST)[0])
        self.assertFalse(retry_evidence(100,'NO_PUBKEY\n'+failure,FIRST)[0])
        self.assertFalse(retry_evidence(124,started+'E: Unable to locate package missing\n',FIRST)[0])
