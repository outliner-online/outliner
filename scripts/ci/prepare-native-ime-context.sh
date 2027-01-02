#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
mkdir -p "${1:?Provide an empty build context directory}"
cp .github/container/Dockerfile.native-ime-runtime "$1/Dockerfile"
cp scripts/poc/native-ime/setup.sh "$1/setup.sh"
cp scripts/native-ime-regression/ubuntu/install-runtime.sh "$1/install-runtime.sh"
cp scripts/native-ime-regression/ubuntu/verify-chrome-versions.sh "$1/verify-chrome-versions.sh"
