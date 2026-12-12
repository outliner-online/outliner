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

The actual [infrastructure job in run 48989478794, attempt 1](https://github.com/outliner-online/outliner/actions/runs/48989478794/job/150680895355)
captured image `ubuntu26` version `20261129.15.1` at
`2026-12-12T15:09:46.234Z`, on tested merge
`e138210c9fb4a7a51c6b7ee20af8c7f7c44dbc47`. Artifact `16623093717`, named
`direct-runner-os-regression-48989478794-1`, contains
`runner-public-apt-evidence.json`. It records the exact Azure/archive/security
priority sequence above with no withheld source or mirror entries. Both the
archive/update/backports and security paragraphs name the Ubuntu archive
keyring, whose SHA-256 is
`80a36b0a6de2f69f49d2df75ef473ccde121e9e190b9ea01d20a4f63778d5c31`.
This current native observation corroborates the Azure configuration. The
separate native acquisition controls establish package authentication and
readiness; the configuration snapshot alone does not. It provides no west-region
source evidence.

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

## Incident image source and history check for #6091

The retained west-region job identifies AWS `us-west-2`, Ubuntu 26.04.1, and
runner image `20261122.9.1`. Its own image link names the official
[`ubuntu26/20261122.9` release](https://github.com/actions/runner-images/releases/tag/ubuntu26%2F20261122.9).
The separately reported Hosted Compute Agent is version `20261111.635`, commit
`b8a594ea514ff44cadb5342986c68b1eac6e22ed`; an image-build script alone does not
establish that agent's eventual source-file configuration.

The [APT configuration script at that exact image tag](https://github.com/actions/runner-images/blob/ubuntu26/20261122.9/images/ubuntu/scripts/build/configure-apt-sources.sh)
recognizes only the Azure and `us-east-2` first mirrors. It appends HTTPS archive
and security entries at priorities 2 and 3 and rewrites the recognized source
URIs to the mirror file. It contains no west-region first-mirror branch or
west-region source rewrite.

The reviewed [public history of that file](https://github.com/actions/runner-images/commits/main/images/ubuntu/scripts/build/configure-apt-sources.sh)
contained nine changes. Its latest change,
[`f2f91839f985dcbde42542557c72de8d0c2970a6`](https://github.com/actions/runner-images/commit/f2f91839f985dcbde42542557c72de8d0c2970a6)
on November 17, 2026, introduced AWS image support with the explicit `us-east-2`
branch. The preceding [cloud-init ordering change](https://github.com/actions/runner-images/commit/9b75b60f5c2a8a890a1c0bf4c169ff50bf96b4be)
waits for initialization and accommodates mirror URLs without a trailing slash;
it does not establish a west-region profile.

The exact-tag [Ubuntu 26.04 build template](https://github.com/actions/runner-images/blob/ubuntu26/20261122.9/images/ubuntu/templates/build.ubuntu-26_04.pkr.hcl)
invokes that APT script. Its [AWS source template](https://github.com/actions/runner-images/blob/ubuntu26/20261122.9/images/ubuntu/templates/source.ubuntu.pkr.hcl)
accepts a region variable, but supplies no APT-list transformation. The reviewed
[environment setup](https://github.com/actions/runner-images/blob/ubuntu26/20261122.9/images/ubuntu/scripts/build/configure-environment.sh)
and [cleanup script](https://github.com/actions/runner-images/blob/ubuntu26/20261122.9/images/ubuntu/scripts/build/cleanup.sh)
also do not establish the missing transformation; the latter removes the APT
snapshot setting without documenting a regional mirror-list rewrite.

These sources establish how the recognized image-build profiles are constructed.
They do not establish how the incident runner acquired its west-region primary,
whether the same alternatives survived that transition, or which ordered next
candidate was authorized and usable under its retained trust/suite/component
constraints. The later [upstream west-region stall report](https://github.com/actions/runner-images/issues/15494)
uses a different image version and supplies no maintainer-confirmed ordered
source configuration that closes this gap.

**#6091 remains unresolved.** Neither the 152-byte list length, the three-record
shape, the region/hostname, nor the known tails of a different generated profile
is used to infer a candidate. The required missing evidence is a trusted record
of the actual west runner's signed source declarations and complete ordered
mirror list, followed by authenticated native acquisition from its already
configured next candidate. This read-only investigation adds no eligible profile
and claims no restored west-region acquisition.
