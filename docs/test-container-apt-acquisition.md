# Jammy test-container APT refresh and installation

[Issue #6089](https://github.com/outliner-online/outliner/issues/6089) concerns
`scripts/install-test-container-os-packages.sh`, the shared Docker OS-package
installer. The original [test-container build](https://github.com/outliner-online/outliner/actions/runs/46665077685/job/142704694344)
reported an unavailable `jammy-security/universe` index, recorded a successful
refresh, and later exhausted its installation budget. That observation establishes
a classification error. It does not establish the cause of the network failure or
that switching archive endpoints would have repaired the separate security source.

## Runtime contract

The installer gives primary and fallback attempts one shared GNU timeout:
`APT_ACQUISITION_BUDGET_SECONDS` defaults to 180 seconds and
`APT_ACQUISITION_SHUTDOWN_GRACE_SECONDS` to 5 seconds. Both are configurable
positive integers. APT retains two acquisition retries, 15-second HTTP
and HTTPS timeouts, IPv4, and normal signature and metadata verification.
Primary installation first runs a download-only pass. Growth of partial
packages and completed archives reset its 15-second inactivity timer.
The aggregate deadline still bounds continuous transfers. Success permits
installation from the authenticated cache. Failure leaves the existing
fallback path available without interrupting dpkg to change archives.

Each selection clears its old lists and runs native `apt-get update` with
`APT::Update::Error-Mode=any`. A partial refresh now reports the source,
`stage=refresh`, and native exit code. That selection cannot print a successful
refresh or start installation. A successful refresh emits a separate package
installation attempt marker; installation failure and aggregate timeout retain
their own diagnostics. Every requested package must pass the final installed-state
query before the Docker layer can succeed.

On a failed attempt the existing single fallback can replace only the configured
primary archive authority in active HTTP(S) declarations. It preserves source
paths, suites, components, keyrings and separately configured
`security.ubuntu.com` entries. Commented, hidden and disabled-only declarations
and an unchanged host selection do not establish a replacement or trigger a
second attempt. The archive rewrite diagnostic identifies exactly which authority
changed; it does not claim a security endpoint was replaced. The fallback does
not receive a new deadline.

## Reproduction and controls

Run the existing Docker installer regression from the repository root:

```bash
bash scripts/tests/test-container-os-packages.integration.sh
```

The partial-refresh suite retains its Playwright `v1.64.1-jammy` base. The shared executable is copied to the same production installer path.
The signed-refresh fixture uses an internal Docker network with no external
egress so that Jammy's IPv4 resolver has an interface. Local HTTP endpoints bind
only to loopback. A fresh GPG key signs each Release; native APT reads its
explicit keyring, and the requested probe is a real `dpkg-deb` package.
The fixture uses no trust bypass and never depends on a public mirror outage.

The native cases enforce the following evidence:

| Case                                        | Required result                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default partial refresh                     | Plain `apt-get update` exits 0, a signed main index is received, and the interrupted security/universe fetch produces a native failed-index warning.                                                                                  |
| Production partial refresh                  | The same signed endpoints produce strict refresh exit 100, no successful refresh marker, no install attempt and no package request. The archive can change once; the independent security failure persists and the installer exits 1. |
| Absent, disabled-only and unchanged primary | No effective archive change, fallback attempt or package installation. Hidden source files and disabled and commented declarations remain unchanged.                                                                                  |
| Valid primary                               | Native refresh, real signed package acquisition, payload receipt and installed-state verification succeed without fallback.                                                                                                           |
| Recoverable primary failure                 | A failed primary index prevents primary installation. A single active Deb822 archive rewrite succeeds through the signed fallback, which supplies the same missing package.                                                           |

Each production call in this isolated fixture sets a 35-second test budget and
5-second grace, sharing that bound across both selections. A separate 300-second
harness guard covers all seven cases and fails if it interrupts the fixture.
The pre-existing full-outage, slow-source, missing-package and installed-tool
controls remain in the same suite. The direct-runner browser acquisition policy
and dependency versions are independent of this Docker-layer correction.

## Post-refresh package stalls

Run `bash scripts/tests/test-container-package-fetch.sh` separately on the
production Dockerfile base. The control verifies a real package and payload.
The progress case streams the signed probe over 18 seconds while the fallback
returns HTTP 404. It requires primary installation within 25 seconds.
The recovery case withholds HTTP headers only for primary package requests.
The outage case stalls both archives and checks that Docker exports no image.

To replay the baseline, mount the installer from `2d6f0376` in place of the
current installer in the control invocation and pass `baseline` to the fixture.
The expected exit is 1 after 25 seconds. Both signed indexes were available,
but Jammy requested the stalled primary package twice without reaching fallback.
With a download inactivity timer the same fault reaches fallback and
installs in about 16 seconds under the same 25-second test bound. This
demonstrates a failure mechanism without identifying the cause of the
original network stall.
