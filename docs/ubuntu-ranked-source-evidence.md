# Ranked Ubuntu source evidence for Azure and us-west-2

## Observed production boundary

The original [Azure Chromium job 142706314133](https://github.com/outliner-online/outliner/actions/runs/46665078088/job/142706314133)
records two signed Ubuntu source paragraphs, three ranked mirror records, and
native APT traffic to `http://azure.archive.ubuntu.com/ubuntu` on December 1, 2026.
The original [us-west-2 Firefox job 143540007180](https://github.com/outliner-online/outliner/actions/runs/46903252131/job/143540007180)
records the corresponding source shape and native APT traffic to
`http://us-west-2.ec2.archive.ubuntu.com/ubuntu` on December 2, 2026.
Both jobs rejected the specialized profile with
`not-observed-ec2-pool-with-existing-next-candidate` and retained the bounded
existing route. Their package failures occurred before browser tests started.

These source-shape diagnostics deliberately do not include the ordered mirror
URIs. The Azure log reports a 144-byte mirror list and the west-region log a
152-byte list, but byte length, priority-key presence and a first-source hostname
do not establish the remaining URI sequence or its authorization. The later APT
traffic proves use of the first source; it does not prove that an alternate
configured source could supply the required packages with the original trust,
suite and component constraints.

## Current implementation and remaining evidence

`scripts/ci/ubuntu_mirror_candidate.py` admits only the originally evidenced
us-east-2 ranked sequence. No Azure or us-west-2 sequence is inferred or added by
the fixture repairs. Existing deadlines, signature checks, package requirements
and hard failures remain in force.

For [#6087](https://github.com/outliner-online/outliner/issues/6087), this is the
explicit diagnostic blocker allowed by REQ-001 when an authorized usable candidate
cannot be established. It is not evidence of restored Azure acquisition.
For [#6091](https://github.com/outliner-online/outliner/issues/6091), recovery remains
unverified: its ordered source and usable-candidate preconditions have not been
established from the retained logs.

A later trusted hosted-runner observation can provide the original source
paragraphs and ordered configured URIs without changing host sources, followed
by native authenticated acquisition using only a candidate already present in
that configuration. Such a new observation must be identified as current runner
evidence. It cannot retroactively reconstruct the incident's redacted list or
prove why the original transfer failed. Admission then still requires the real
bounded setup, one no-download installation, actual browser readiness, and the
negative controls specified by the respective issue.

## Current hosted-runner capture

The infrastructure regression job now runs
`scripts/ci/runner-public-apt-evidence.cjs` before any native fixture setup. It
records the runner image version, workflow run/attempt/commit identity, SHA-256
of the fixed Ubuntu source and mirror files, signed Ubuntu source declarations,
and the exact configured order and priority of recognized public Ubuntu URIs.
The JSON is retained alongside the native scenario logs.

Only credential-free public Ubuntu archive/security/Azure/EC2 URIs and the
standard Ubuntu archive keyring declaration are emitted. Unknown sources,
credentials, unsupported options and arbitrary metadata are withheld and counted;
this reporter never dumps third-party source files. A withheld record means the
snapshot cannot establish the complete candidate sequence. The reporter reads
files without updating APT, writing sources or changing eligibility. Its output
is current configuration provenance, not a signature-verification result, a
successful package acquisition, or a retrospective reconstruction of either
incident.
