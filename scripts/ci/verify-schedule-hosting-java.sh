#!/usr/bin/env bash
set -euo pipefail

expected_version='21.0.13.1+2-LTS'
if [[ -z "${JAVA_HOME:-}" || ! -x "$JAVA_HOME/bin/java" || "$(command -v java)" != "$JAVA_HOME/bin/java" ]]; then
  echo "Schedule Hosting requires the image-owned Java on PATH." >&2
  exit 1
fi

if ! properties="$("$JAVA_HOME/bin/java" -XshowSettings:properties -version 2>&1)" ||
  ! grep -Fxq "    java.runtime.version = $expected_version" <<< "$properties" ||
  ! grep -Fxq "    java.vendor = Eclipse Adoptium" <<< "$properties"; then
  printf 'Schedule Hosting requires Eclipse Adoptium Java %s. Java reported:\n%s\n' \
    "$expected_version" "$properties" >&2
  exit 1
fi
printf 'Verified Schedule Hosting Java %s (Eclipse Adoptium) at %s\n' "$expected_version" "$JAVA_HOME"
