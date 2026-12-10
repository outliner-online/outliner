#!/usr/bin/env bash
# Pilot only, called from client/. Keep the normal workflow run script untouched.
set -euo pipefail
npm run github:test:e2e -- --project=new-5
