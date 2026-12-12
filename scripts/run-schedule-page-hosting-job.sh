#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"

separator=0
for argument in "$@"; do
  if [[ "$argument" == "--" ]]; then
    break
  fi
  separator=$((separator + 1))
done

if [[ $separator -eq 0 || $separator -ge $# ]]; then
  echo "usage: $0 <dependency check> [args ...] -- <contract command> [args ...]" >&2
  exit 2
fi

dependency_check=("${@:1:separator}")
contract_command=("${@:$((separator + 2))}")

bash "$repo/scripts/ci/install-schedule-hosting-browser.sh" "${dependency_check[@]}"
exec bash "$repo/scripts/run-schedule-page-hosting-contract.sh" "${contract_command[@]}"
