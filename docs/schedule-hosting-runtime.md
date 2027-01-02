# Schedule Hosting runtime

The required `Schedule standalone Hosting contract / schedule-hosting-page`
check runs on pull requests and pushes to main. Its job container is pinned to
`ghcr.io/outliner-online/outliner@sha256:db596c814ffc7e4ac1fcee88f0582bc46ee6a452019f0b8ab7caed2d28eda104`.
Anonymous pull returned HTTP 401. Only this job requests `packages: read` in
addition to `contents: read`. The runner authenticates the container pull with
`github.actor` and the ephemeral `github.token`. Checkout disables persistent
credentials.

## Image provenance

`.github/container/Dockerfile.schedule-hosting` records the source OCI digests
for Playwright Python 1.65.2 on Jammy and the Docker Official Image for the
Eclipse Temurin 21 Jammy JRE. Docker verifies the selected image content
against those digests. The build copies the JRE tree into the Playwright image
and runs the Java gate with networking disabled. The gate checks that Java
resolves to the image-owned executable, starts successfully and reports the
expected vendor and exact runtime version, initially Eclipse Adoptium
`21.0.13.1+2-LTS`. The image verification workflow tests the built artifact
without networking or a populated Java tool cache.

The [protected-main publisher][producer] verified this digest by authenticated
pull, image ID, platform, source revision and offline Java execution. The
approved home is `/opt/java/openjdk`. The pinned Firebase CLI
(`.firebase-tools-version`, 15.22.1) requires Java 21 or newer. An earlier
[hosted verification job][evidence] exercised that CLI, Java 21 and the locked
Playwright Chromium at `ae5e4b1c9c377d04ccf276166f72c086f8098100`.

## Consumer acceptance and evidence

Record the ordinary PR run, job URL and tested commit for each supported PR
origin. The publisher and earlier verification runs establish producer evidence
only. Consumer access and end-to-end acceptance require the following results
from the required check.

1. **Cold start.** Confirm the runner pulls the digest above. The container
   maps Adoptium metadata hosts to loopback. After checkout and Node setup,
   it also maps the GitHub release hosts to loopback and verifies that HTTPS
   connections are refused. Check the host probe lines, fresh tool and Firebase
   emulator directories, and the image verifier's exact vendor, version and
   home before installation and again before the contract. The locked browser
   and Firebase emulator downloads can still use their own distribution hosts.
2. **Real contract.** Require the controlled apt failure, verified Chromium
   launch, Firebase CLI version, Auth, Firestore, Functions and Hosting startup
   for `demo-schedule-contract`, the five standalone cases and three schedule
   visibility cases, and emulator shutdown. The browser test checks that the
   executable used by the clean contract matches the preparation probe.
3. **Fault controls.** The final step independently replays the required
   contract step's Bash body. An empty Java home and a JVM startup failure must
   each exit 1 before browser preparation. In a private source copy, routing
   `/api/list-schedules` to the GET-only `health` function must cause a real
   Playwright assertion failure on HTTP 405, Firebase exit 1 and a failed
   wrapper test. The check fails if any control accepts its fault or fails
   for an unexpected reason.

For independent **red check** evidence, use separate authorized PR revisions
based on the same consumer. Apply one fault per revision and retain each
failed check URL. Mask `/opt/java/openjdk` with a container tmpfs for missing
Java, set `JAVA_TOOL_OPTIONS=-XX:NotARealJvmOption` for unusable Java, or change
only the schedule rewrite in `firebase.json` as above. Require the corresponding
failure at the Java gate or real contract step. Restore the clean revision and
record its successful required check. The in-job controls report subprocess
outcomes separately from these hosted check conclusions.

## Publish, refresh and roll back

1. Review the producer and merge it through the normal protected main process.
   Manually dispatch **Publish Schedule Hosting runtime candidate** on protected
   `main` in `outliner-online/outliner`. The job uses the existing Actions token
   and `ghcr.io/outliner-online/outliner` package. It builds and tests the image
   before login, then publishes a run-and-attempt-specific candidate tag.
2. Take the immutable digest from the successful job summary. The job pulls
   that digest, checks the platform and source revision, confirms that the
   image ID matches the locally tested image, and runs the offline Java gate.
   Package visibility and access settings stay as configured. Confirm the
   required job can pull the digest for all supported PR origins before
   proceeding. If current package access prevents a required PR origin from
   pulling it, resolve access with the owner before activation.
3. In a separate consumer PR, update the literal digest in
   `.github/workflows/ci-schedule-hosting-page.yml`, the pin and version in
   `scripts/tests/test_schedule_hosting_{browser_runtime,consumer}.py` and
   the provenance here. Repeat the consumer acceptance checks above. Retain
   the evidence with the review.

For updates, resolve both image pins from the official publishers, verify the
digests against the publisher registries, and update the Java gate's exact
runtime version alongside any Java pin change. Repeat the same publish and
activation procedure. Recheck the pinned Firebase CLI's minimum Java major
when changing either runtime. Roll back by restoring the previous verified
consumer digest and matching assertions in a reviewed PR.

[producer]: https://github.com/outliner-online/outliner/actions/runs/52191151997/job/161390947525
[evidence]: https://github.com/outliner-online/outliner/actions/runs/51764487828/job/160027120081
