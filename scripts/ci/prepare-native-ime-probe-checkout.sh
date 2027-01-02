#!/usr/bin/env bash
# Prepare the standalone probe checkout and its separate evidence mounts.
set -euo pipefail
root=$(git rev-parse --show-toplevel)
root=$(realpath "$root")
sha=$(git -C "$root" rev-parse HEAD)
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
: "${1:?Provide a new scratch checkout path and optional evidence mount paths}"
mounts=()
for path in "$@"; do
  mount=$(realpath -m "$path")
  if [[ "$mount" == "$root" || "$mount" == "$root/"* ]]; then
    echo 'Place all probe mounts outside the source checkout' >&2
    exit 1
  fi
  mounts+=("$mount")
done
# Create readable container mounts without chmod on their private scratch parent.
umask 022
mkdir -m 755 -- "${mounts[@]}"
target=${mounts[0]}
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git --git-dir="$target/.git" --work-tree="$target" \
  init -q --template= --initial-branch=probe
# The reference probe asks only for rev-parse HEAD and the checkout root.
# Use an identity marker without importing the original Git objects or config.
printf '%s\n' "$sha" > "$target/.git/refs/heads/probe"

files=(
  scripts/ci/e2e-runtime-registry.py
  scripts/native-ime-regression/report.py
  scripts/poc/native-ime/{observer.py,x11.py}
  scripts/native-ime-regression/ubuntu/{build-observer.sh,check-selection.py,evidence.py,identity.py}
  scripts/native-ime-regression/ubuntu/{layout.js,panel.py,prediction.py,probe-runtime.sh,probe.js,reference.html}
  scripts/native-ime-regression/ubuntu/{regression.py,run.sh,runtime-proof.py,selection-observer.cpp,selection.py,verdict.py}
)
for file in "${files[@]}"; do
  [[ $(realpath "$root/$file") == "$root/$file" ]]
  install -D -m 644 "$root/$file" "$target/$file"
done
