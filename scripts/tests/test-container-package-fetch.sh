#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
base=$(awk '/^FROM / {print $2; exit}' .github/container/Dockerfile)
installer=/usr/local/bin/install-test-container-os-packages
fixture=scripts/tests/fixtures/test-container-apt/signed-refresh.cjs
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Fresh package state for every case. Keep all signed fixture traffic local.
for mode in control progress recover; do
    timeout 180 docker run --rm --add-host security.ubuntu.com:127.0.0.1 \
        -e http_proxy= -e HTTP_PROXY= -e no_proxy='*' \
        -v "$PWD/scripts/install-test-container-os-packages.sh:$installer:ro" \
        -v "$PWD/$fixture:/signed.cjs:ro" "$base" node /signed.cjs "$mode"
done

# Propagate the real installer status through RUN and check the export boundary.
cp scripts/install-test-container-os-packages.sh "$work/install.sh"
cp "$fixture" "$work/signed.cjs"
cat > "$work/Dockerfile" <<EOF_BUILD
FROM $base
RUN --mount=type=bind,target=/fixture install /fixture/install.sh $installer && \
    env http_proxy= HTTP_PROXY= no_proxy='*' node /fixture/signed.cjs outage
EOF_BUILD
status=0
timeout 180 docker build --progress=plain --no-cache --add-host security.ubuntu.com:127.0.0.1 \
    --iidfile "$work/image" "$work" 2>&1 | tee "$work/output.log" || status=$?
test "$status" = 1
test ! -s "$work/image"
grep -q 'SIGNED_APT_DEADLINE_VERIFIED outage' "$work/output.log"
