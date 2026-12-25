# Schedule Hosting runtime

The standalone `Schedule standalone Hosting contract / schedule-hosting-page`
check uses Chromium and Firebase Hosting, Functions, Auth and Firestore. The
pinned Firebase CLI version in `.firebase-tools-version` is 15.22.1 at the
initial image revision. The hosted contract on the verification revision
`ae5e4b1c9c377d04ccf276166f72c086f8098100` exercised that version with Java 21
and the locked Playwright Chromium. See the [hosted verification job][evidence].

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

## Publish and activate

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
3. In a separate change, set the existing consumer job's container image to
   the verified registry digest. Replace the Java setup action with a Bash
   step running `/usr/local/bin/verify-schedule-hosting-java` before dependency
   installation. Update the workflow assertions in
   `scripts/tests/test_schedule_hosting_browser_runtime.py` for the new image
   pin and Java gate. Keep the required check identity, read-only permissions,
   browser preparation and real Hosting/Functions contract gates.
4. Verify the activation through the required job with empty Java and Firebase
   caches and known vendor metadata and download hosts unavailable. Capture
   the real contract result, confirm failures for missing and incompatible or
   unusable Java, and confirm that a broken Hosting rewrite fails the check.
   Keep the verification evidence with the activation review.

For updates, resolve both image pins from the official publishers, verify the
digests against the publisher registries, and update the Java gate's exact
runtime version alongside any Java pin change. Repeat the same publish and
activation procedure. The previous immutable consumer digest is the rollback
target once activation has landed.

[evidence]: https://github.com/outliner-online/outliner/actions/runs/51764487828/job/160027120081
