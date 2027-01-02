#!/usr/bin/env bash
# The PR checkout is GitHub's synthetic merge. Compare its effective change to its base.
set -euo pipefail
base=${1:?}
merge=${2:?}
[[ "$base" =~ ^[0-9a-f]{40}$ && "$merge" =~ ^[0-9a-f]{40}$ ]]
test "$(git rev-parse HEAD)" = "$merge"
git merge-base --is-ancestor "$base" "$merge"
status=0
git diff --quiet "$base" "$merge" -- \
  scripts/poc/native-ime/setup.sh scripts/poc/native-ime/test-setup.sh \
  scripts/native-ime-regression/ubuntu/install-runtime.sh scripts/ci/prepare-native-ime-context.sh \
  .github/container/Dockerfile.native-ime-runtime .github/workflows/native-ime-regression.yml \
  .github/actions/native-ime-ubuntu/action.yml \
  .github/workflows/e2e-runtime.yml .github/actions/publish-runtime-candidate \
  scripts/native-ime-regression/ubuntu/verify-chrome-versions.sh \
  scripts/native-ime-regression/ubuntu/probe-runtime.sh scripts/native-ime-regression/ubuntu/runtime-proof.py \
  scripts/ci/e2e-runtime-registry.py \
  scripts/native-ime-regression/setup-changed.sh || status=$?
case $status in
  0) echo 'setup=false' ;;
  1) echo 'setup=true' ;;
  *) exit "$status" ;;
esac
