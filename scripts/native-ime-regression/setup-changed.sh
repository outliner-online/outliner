#!/usr/bin/env bash
# Compare the synthetic merge to its first parent, which is present at depth two.
set -euo pipefail
merge=${1:?}
head=${2:?}
[[ "$merge" =~ ^[0-9a-f]{40}$ && "$head" =~ ^[0-9a-f]{40}$ ]]
parents=$(git rev-list --parents -n 1 HEAD)
read -r checkout base second extra <<< "$parents"
if [[ "$checkout" != "$merge" || ! "$base" =~ ^[0-9a-f]{40}$ || "$second" != "$head" || -n "$extra" ]]; then
  echo 'Expected the workflow merge checkout with the PR head as its second parent' >&2
  exit 1
fi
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
