#!/usr/bin/env bash

set -euo pipefail

if (( $# != 3 )); then
    echo "usage: $0 CASE BUILD_STATUS LOG" >&2
    exit 64
fi

case_name=$1
build_status=$2
log=$3

if [[ ! "$build_status" =~ ^[0-9]+$ ]]; then
    echo "Invalid build status for ${case_name}: ${build_status}" >&2
    exit 64
fi
if (( build_status == 0 )); then
    echo "Negative control unexpectedly built successfully: ${case_name}" >&2
    exit 1
fi
if (( build_status == 124 || build_status == 137 )); then
    echo "Regression harness timed out before ${case_name} reported its own failure." >&2
    exit 1
fi

installer_status=$(sed -n 's/.*INSTALLER_EXIT_STATUS=\([0-9][0-9]*\).*/\1/p' "$log" | tail -n 1)
if [[ -z "$installer_status" || "$installer_status" == 0 ]]; then
    echo "Negative control lacks a nonzero installer-reported status: ${case_name}" >&2
    exit 1
fi

case "$case_name" in
    unavailable)
        watchdog_status=$(sed -n 's/.*UNAVAILABLE_WATCHDOG_EXIT_STATUS=\([0-9][0-9]*\).*/\1/p' "$log" | tail -n 1)
        if [[ -z "$watchdog_status" || "$watchdog_status" == 124 || "$watchdog_status" == 137 ||
            "$watchdog_status" != "$installer_status" ]]
        then
            echo "Unavailable control ended at its in-container watchdog instead of the installer." >&2
            exit 1
        fi
        for evidence in \
            'APT fetch attempt: primary host 127.0.0.1:18081' \
            'APT fetch failure: primary host 127.0.0.1:18081' \
            'APT fetch attempt: fallback host 127.0.0.1:18082' \
            'APT fetch failure: fallback host 127.0.0.1:18082'
        do
            if ! grep -Fq "$evidence" "$log"; then
                echo "Unavailable control lacks endpoint evidence: ${evidence}" >&2
                exit 1
            fi
        done
        for endpoint in '127.0.0.1:18081' '127.0.0.1:18082'; do
            if ! grep -Eq "Err:[^[:space:]]*[[:space:]]+http://${endpoint}([/[:space:]]|$)" "$log"; then
                echo "Unavailable control lacks native failed-fetch evidence for ${endpoint}" >&2
                exit 1
            fi
        done
        ;;
    slow)
        grep -Fq 'exceeded its 5-second aggregate budget' "$log" || {
            echo "Slow control lacks the installer timeout failure." >&2
            exit 1
        }
        ;;
    missing)
        # docker run propagates the installer status directly. Require its
        # complete failure sequence after admission, excluding setup output.
        if [[ $build_status != 1 ]] || ! awk '
            /^MISSING_ADMITTED$/ { admitted++; stage = 1 }
            stage == 1 && /^APT package installation attempt: primary host / { stage = 2 }
            stage == 2 && $0 == "E: Unable to locate package outliner-package-that-does-not-exist" { stage = 3 }
            stage == 3 && /^APT package installation failure: primary host / { stage = 4 }
            /^INSTALLER_EXIT_STATUS=/ { receipts++ }
            /exceeded its .* aggregate budget/ { expired = 1 }
            END { exit !(admitted == 1 && stage == 4 && !expired && receipts == 1 && $0 == "INSTALLER_EXIT_STATUS=1") }
        ' "$log"; then
            echo "Missing-package execution failed to establish the native APT refusal." >&2
            exit 1
        fi
        ;;
    *)
        echo "Unknown negative case: ${case_name}" >&2
        exit 64
        ;;
esac
