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

## Current Azure declaration and bounded correction

The upstream [runner image source configuration at commit
c0ba054dfb3d1a8c4d74e4b0e854bf8b92173b09](https://github.com/actions/runner-images/blob/c0ba054dfb3d1a8c4d74e4b0e854bf8b92173b09/images/ubuntu/scripts/build/configure-apt-sources.sh)
(blob `7821a5f5091fc9680d58016664c66f12b1d84041`) explicitly emits this sequence
when the original source uses the Azure archive:

| Position | Configured URI                            | Metadata     |
| -------- | ----------------------------------------- | ------------ |
| 1        | `http://azure.archive.ubuntu.com/ubuntu/` | `priority:1` |
| 2        | `https://archive.ubuntu.com/ubuntu/`      | `priority:2` |
| 3        | `https://security.ubuntu.com/ubuntu/`     | `priority:3` |

The image script replaces only the matching Ubuntu URI in the existing DEB822
source declarations. This is authoritative current image-configuration evidence;
it does not reconstruct the incident's redacted mirror file or establish a
universal availability claim.

`scripts/ci/ubuntu_mirror_candidate.py` admits this exact Azure sequence in addition
to the previously supported us-east-2 sequence. Both require the same separate
signed Resolute archive/security paragraphs, four components, and unchanged Ubuntu
archive keyring. Failure attribution is bound to the first URI actually admitted
from that sequence. Azure errors cannot trigger a retry for an EC2 declaration,
or vice versa. A different priority, candidate, source contract, or region remains
unsupported. The private retry retains the existing next archive candidate and
leaves the original security paragraph and host files unchanged.

The native Azure positive control first verifies prepared Chromium, then removes
`lsof` and every font package required by the locked Playwright contract, including
all corresponding prepared and ordinary cached package bytes. Its controlled first
source serves real signed Ubuntu metadata but stalls required package bodies.
The shipped setup must acquire the missing font and `lsof` bytes from the configured
HTTPS archive candidate, perform exactly one no-download installation, verify all
required packages, and execute a real Chromium page assertion. The negative arms
require fatal outcomes for exhausted transport, unavailable required security
indexes, and source validity overrides. Existing EC2, missing-package, and
unsupported-layout controls remain in the native suite.

For [#6087](https://github.com/outliner-online/outliner/issues/6087), recovery is
scoped to this exact currently evidenced declaration and its native authenticated
acquisition controls. The new evidence does not identify the cause of the original
Azure transfer failure. All original aggregate and phase budgets remain in force.

For [#6091](https://github.com/outliner-online/outliner/issues/6091), recovery remains
unverified. The authoritative image script does not declare a us-west-2 sequence,
and the original incident does not retain its ordered alternatives. The west
region is still excluded; neither a matching byte count nor Azure/east-region
success authorizes it. A trusted current observation can establish a new configured
sequence, but authenticated native acquisition and its negative controls would
still be required before a separate recovery claim.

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
