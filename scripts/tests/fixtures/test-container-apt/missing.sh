#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
verify="$here/../../verify-container-negative-case.sh"
work=$(mktemp -d)
control="outliner-apt-missing-$BASHPID"
trap 'timeout 10 docker rm -f "$control" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

# Allow separate preparation and installer deadlines plus Docker startup and teardown.
status=0
timeout -k 5 120 docker run --rm --name "$control" --network none \
    -v "$here/signed-refresh.cjs:/signed-refresh.cjs:ro" "$1" bash -ceu '
        export LC_ALL=C
        timeout -k 5 60 node /signed-refresh.cjs prepare-missing || {
            echo "Missing-package preparation failed (status $?)." >&2
            exit 70
        }
        echo MISSING_ADMITTED
        status=0
        APT_ACQUISITION_BUDGET_SECONDS=30 /usr/local/bin/install-test-container-os-packages \
            outliner-package-that-does-not-exist || status=$?
        echo "INSTALLER_EXIT_STATUS=$status"
        exit "$status"
    ' >"$work/run" 2>&1 || status=$?
cat "$work/run"
"$verify" missing "$status" "$work/run"

# Challenge the verifier with mutations of this run's native evidence.
reject() {
    if "$verify" missing "$1" "$2" 2>"$work/error"; then
        echo "Missing-package verifier accepted $3." >&2
        exit 1
    fi
}
reject 0 "$work/run" success
reject 124 "$work/run" watchdog
reject 137 "$work/run" kill
for evidence in MISSING_ADMITTED INSTALLER_EXIT_STATUS 'E: Unable to locate package'; do
    grep -Fv "$evidence" "$work/run" >"$work/incomplete"
    reject "$status" "$work/incomplete" "absent $evidence"
done
sed 's/outliner-package-that-does-not-exist/another-package/g' "$work/run" >"$work/unrelated"
reject "$status" "$work/unrelated" "unrelated failure"
