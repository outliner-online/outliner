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
to the previously supported us-east-2 sequence. The separately captured west
sequence below now uses the same contract. All require separate
signed Resolute archive/security paragraphs, four components, and unchanged Ubuntu
archive keyring. Failure attribution is bound to the first URI actually admitted
from that sequence. Azure errors cannot trigger a retry for an EC2 declaration,
or vice versa. A different priority, candidate, source contract, or uncaptured
region remains unsupported. The private retry retains the existing next archive candidate and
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

For [#6091](https://github.com/outliner-online/outliner/issues/6091), the image script
and original incident still do not establish the older runner's ordered west
alternatives. The later complete hosted capture below independently establishes
the exact current west declaration. The correction is limited to that declaration
and its native authenticated acquisition controls; neither byte counts nor
Azure/east-region success authorize additional profiles or reconstruct the older incident.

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
readiness; the configuration snapshot alone does not. This Azure snapshot itself
provides no west-region source evidence.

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

## Current complete west declaration and native controls

A later [hosted infrastructure run, 48998529581 attempt 1](https://github.com/outliner-online/outliner/actions/runs/48998529581),
captured the actual west configuration at `2026-12-12T16:37:09.882Z` on Ubuntu image
`ubuntu26` version `20261129.15.1`. Its
[artifact metadata](https://api.github.com/repos/outliner-online/outliner/actions/artifacts/16628275082)
identifies workflow head `dd69316b3d1ba95f5e6d0ff64e31af46e8c7dd07`.
The original reporter separately identifies the tested PR merge checkout as
`59184b703b6b1d383fb4141236a7eab7b6708d04`; these identities are preserved separately.
The artifact ZIP's verified SHA-256 is
`6aadec901cb00127a889a399b1915ef4bdab8a41bd9b9c89510fc38cef0f90c9`.

The retained public JSON is copied to
`scripts/tests/fixtures/direct-runner-os/west-runner-capture.json`.
Both source and mirror withheld counts are zero. Its archive paragraph contains
`resolute resolute-updates resolute-backports`; its separate security paragraph
contains `resolute-security`. Both use the image mirror list, all four Ubuntu
components and the canonical Ubuntu archive keyring. The ordered records are:

| Position | Configured URI                                    | Metadata     |
| -------- | ------------------------------------------------- | ------------ |
| 1        | `http://us-west-2.ec2.archive.ubuntu.com/ubuntu/` | `priority:1` |
| 2        | `https://archive.ubuntu.com/ubuntu/`              | `priority:2` |
| 3        | `https://security.ubuntu.com/ubuntu/`             | `priority:3` |

The source file SHA-256 is
`4bf9b25f76b0cf5216152274a0040ac8dd2738031faf1e364ac50b810b790d34`,
the mirror file SHA-256 is
`1d37d869d0c853abf8b235c1935fa2ad67b208485f11c4ac5e7b8a04acc51146`,
and the keyring SHA-256 is
`80a36b0a6de2f69f49d2df75ef473ccde121e9e190b9ea01d20a4f63778d5c31`.
The native fixture derives the source declarations from those recorded fields,
reproduces the exact mirror bytes, and requires the matching keyring.
Running the original production classifier at `8622f836` against this sanitized
declaration reproduced exit 78 with
`not-observed-ranked-pool-with-existing-next-candidate` before admission was changed.

Only the exact captured west primary is added to the existing admission map.
Failure attribution must match that admitted primary; no other region, reordered
candidate, weakened source field, suite change or new mirror is inferred.
The same private retry preserves the original security paragraph and host source
files, uses only the already configured HTTPS archive candidate, retains the
600-second aggregate and 150/270-second acquisition ceilings, and installs once
with no downloads only after complete acquisition.

Five native cases exercise the actual Firefox setup entry point:

- A controlled healthy west endpoint forwards genuine signed Ubuntu metadata and
  package bytes. A truly absent, uncached lsof must be acquired from that endpoint
  without any retry, followed by exactly one offline installation and a real
  locked Firefox page assertion.
- A deterministic slow west endpoint cannot complete package bodies before the
  existing first-download ceiling. The configured HTTPS archive must then supply
  the missing bytes, with one private retry, one offline installation and the same
  Firefox handoff.
- An unavailable configured archive must retain native exit 100 and leave the
  required package absent, with no installation or Firefox readiness.
- Missing and unsuitable candidate declarations must stay unsupported. A slow
  primary then produces the entry point's native timeout under an explicitly
  marked 120-second test-only budget, with missing lsof, unchanged package state,
  no successful acquisition claim and no Firefox handoff. An outer harness abort
  cannot satisfy either control.

The healthy-primary endpoint is controlled; it does not establish that the public
west host was available when the configuration was captured. The HTTPS candidate
acquisition control establishes authentication and availability for the actual
native test transaction, not universal availability. Neither this current capture
nor these controls reconstructs the original incident's missing alternatives or
identifies the cause of its network slowdown.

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

These historical sources alone left #6091 unresolved. Neither the 152-byte list
length, the three-record shape, the region/hostname, nor the known tails of a
different profile is used to infer a candidate. The later hosted capture supplies
a separate, complete current declaration; the native controls above establish
the acquisition boundary for that current profile. The historical gaps remain
explicit, and no claim about the original slowdown's cause is made.
