#!/usr/bin/env bash
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"

invoke_playwright_contract() {
  if [[ -n "${SCHEDULE_PLAYWRIGHT_INVOCATION_MARKER:-}" ]]; then
    : >"$SCHEDULE_PLAYWRIGHT_INVOCATION_MARKER"
    return
  fi
  SCHEDULE_HOSTING_ORIGIN="$1" SKIP_AUTO_SETUP=1 bash scripts/test.sh \
    client/e2e/hosting-schedule/sch-service-hosting-contract-4d23a6b8.spec.ts -- \
    --config=playwright.schedule-service-hosting.config.ts
}

wait_for_unrelated_fixture() {
  local pid="$1"
  local origin="$2"
  local attempts="${SCHEDULE_UNRELATED_FIXTURE_READINESS_ATTEMPTS:-50}"
  local attempt
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
      echo "Unrelated Schedule fixture exited before becoming ready at $origin" >&2
      return 1
    fi
    if node - "$origin" <<'JS' 2>/dev/null
const http = require("node:http");
const origin = process.argv[2];
const request = http.get(origin, { timeout: 250 }, response => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", chunk => body += chunk);
    response.on("end", () => process.exit(response.statusCode === 200 && body === "schedule-unrelated-fixture" ? 0 : 1));
});
request.on("timeout", () => request.destroy());
request.on("error", () => process.exit(1));
JS
    then
      return 0
    fi
    sleep 0.1
  done
  echo "Unrelated Schedule fixture did not return its identifying response at $origin after $attempts attempts" >&2
  return 1
}

start_unrelated_fixture() {
  if [[ -n "${SCHEDULE_UNRELATED_FIXTURE_COMMAND:-}" ]]; then
    bash -c "$SCHEDULE_UNRELATED_FIXTURE_COMMAND" &
  else
    node -e 'require("node:http").createServer((_,r)=>r.end("schedule-unrelated-fixture")).listen(57100,"127.0.0.1")' &
  fi
  unrelated_pid=$!
  wait_for_unrelated_fixture "$unrelated_pid" "http://127.0.0.1:57100"
}

if [[ "${1:-}" == "--exercise-unrelated-fixture" ]]; then
  unrelated_pid=""
  trap '[[ -z "$unrelated_pid" ]] || kill "$unrelated_pid" 2>/dev/null || true' EXIT
  start_unrelated_fixture
  invoke_playwright_contract "http://127.0.0.1:57100"
  exit
fi

if [[ "${1:-}" == "--regression-fixture-startup-failure" ]]; then
  regression_dir="$(mktemp -d "${TMPDIR:-/tmp}/schedule-fixture-regression.XXXXXXXX")"
  trap 'rm -rf "$regression_dir"' EXIT
  failure_commands=('exit 23' "node -e 'require(\"node:http\").createServer((_,r)=>r.end(\"wrong-fixture\")).listen(57100,\"127.0.0.1\")'")
  failure_diagnostics=('exited before becoming ready' 'did not return its identifying response')
  for index in 0 1; do
    rm -f "$regression_dir/playwright-invoked"
    if SCHEDULE_UNRELATED_FIXTURE_COMMAND="${failure_commands[$index]}" \
      SCHEDULE_UNRELATED_FIXTURE_READINESS_ATTEMPTS=2 \
      SCHEDULE_PLAYWRIGHT_INVOCATION_MARKER="$regression_dir/playwright-invoked" \
      "$0" --exercise-unrelated-fixture >"$regression_dir/output" 2>&1; then
      echo "Unready Schedule fixture was unexpectedly accepted" >&2
      exit 1
    fi
    if ! grep -q "${failure_diagnostics[$index]}" "$regression_dir/output"; then
      echo "Fixture startup failure did not emit the required diagnostic" >&2
      cat "$regression_dir/output" >&2
      exit 1
    fi
    if [[ -e "$regression_dir/playwright-invoked" ]]; then
      echo "Playwright was invoked after the unrelated Schedule fixture failed to start" >&2
      exit 1
    fi
  done
  exit
fi

if [[ "${1:-}" == "--validate-only" ]]; then
  node "$repo/scripts/discover-schedule-hosting-origin.cjs"
  exit
fi

if [[ "${1:-}" == "--run-contract" ]]; then
  origin="$(node "$repo/scripts/discover-schedule-hosting-origin.cjs")"
  echo "Validated Schedule Hosting emulator origin: $origin"

  # These rejection checks use the same CI-owned entry point and validator as
  # the contract. Neither may reach Playwright successfully.
  rejection_log="$(mktemp "${TMPDIR:-/tmp}/schedule-hosting-rejection.XXXXXXXX")"
  trap 'rm -f "$rejection_log"' EXIT
  for rejected_origin in 'not-an-origin' "${SCHEDULE_UNRELATED_ORIGIN:?}"; do
    if SCHEDULE_HOSTING_ORIGIN="$rejected_origin" "$0" --validate-only >"$rejection_log" 2>&1; then
      echo "Invalid Schedule Hosting origin was unexpectedly accepted: $rejected_origin" >&2
      exit 1
    fi
    if ! grep -q 'Schedule Hosting origin validation failed:' "$rejection_log"; then
      echo "Invalid Schedule Hosting origin failed without the required diagnostic: $rejected_origin" >&2
      cat "$rejection_log" >&2
      exit 1
    fi
  done
  rm -f "$rejection_log"
  trap - EXIT

  invoke_playwright_contract "$origin"
  exit
fi

fixture="$(mktemp -d "${TMPDIR:-/tmp}/outliner-schedule.XXXXXXXX")"
unrelated_pid=""
trap '[[ -z "$unrelated_pid" ]] || kill "$unrelated_pid" 2>/dev/null || true; rm -rf "$fixture"' EXIT
"$0" --regression-fixture-startup-failure
mkdir -p "$fixture/public"
mkdir -p "$fixture/home"
(cd "$repo/client" && env -i HOME="$fixture/home" PATH="$PATH" SCHEDULE_HOSTING_BUILD_DIR="$fixture/public" \
  VITE_USE_FIREBASE_EMULATOR=true VITE_FIREBASE_API_KEY=emulator-only \
  VITE_FIREBASE_AUTH_DOMAIN=demo-schedule-contract.firebaseapp.com \
  VITE_FIREBASE_PROJECT_ID=demo-schedule-contract VITE_FIREBASE_STORAGE_BUCKET=demo-schedule-contract.appspot.com \
  VITE_FIREBASE_MESSAGING_SENDER_ID=123456789 VITE_FIREBASE_APP_ID=emulator-only \
  VITE_FIREBASE_EMULATOR_HOST=127.0.0.1 VITE_AUTH_EMULATOR_PORT=59199 \
  ./node_modules/.bin/vite build --config e2e/fixtures/schedule-service-hosting/vite.config.ts --mode schedule-contract)

# Keep the repository's actual rewrite table. Only local fixture/port selection differs.
node - "$repo" "$fixture" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const [repo, fixture] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(path.join(repo, "firebase.json")));
config.functions = [{ source: path.relative(fixture, path.join(repo, "functions")), runtime: "nodejs22" }];
config.hosting.public = "public";
fs.copyFileSync(path.join(repo, "firestore.rules"), path.join(fixture, "firestore.rules"));
config.firestore.rules = "firestore.rules";
fs.copyFileSync(path.join(repo, "firestore.indexes.json"), path.join(fixture, "firestore.indexes.json"));
config.firestore.indexes = "firestore.indexes.json";
delete config.storage;
config.emulators = {
  auth: {host:"127.0.0.1",port:59199}, firestore:{host:"127.0.0.1",port:58180},
  functions:{host:"127.0.0.1",port:57170}, hosting:{host:"127.0.0.1",port:57137},
  hub:{host:"127.0.0.1",port:54100}, logging:{host:"127.0.0.1",port:54101},
  ui:{enabled:false}, singleProjectMode:true,
};
fs.writeFileSync(path.join(fixture, "firebase.json"), JSON.stringify(config));
JS
cd "$repo"
mkdir -p "$fixture/home"
# A responsive server on the old fixed port proves that reachability alone is
# not accepted as evidence of ownership by this Firebase invocation.
start_unrelated_fixture
env -i HOME="$fixture/home" PATH="$PATH" CI=true SENTRY_DSN= \
  FIREBASE_CLI_DISABLE_UPDATE_CHECK=true XDG_CACHE_HOME="$fixture/cache" PWTEST_CACHE_DIR="$fixture/playwright-cache" \
  PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" \
  FIREBASE_EMULATORS_PATH="${FIREBASE_EMULATORS_PATH:-$HOME/.cache/firebase/emulators}" \
  SCHEDULE_EMULATOR_HUB_ORIGIN=http://127.0.0.1:54100 SCHEDULE_UNRELATED_ORIGIN=http://127.0.0.1:57100 \
  node scripts/firebase-cli-npm.cjs emulators:exec --project demo-schedule-contract \
  --config "$fixture/firebase.json" --only auth,firestore,functions,hosting \
  'bash scripts/test-schedule-service-hosting.sh --run-contract'
