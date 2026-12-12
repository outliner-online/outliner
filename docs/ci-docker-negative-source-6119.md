# Verify native Docker source and check attribution

This procedure verifies the GitHub boundary required by #6119. The producer
input and native SHA verification must already be merged to main. The consumer
commit must be on an open PR's source branch before starting these controls.
No workflow permissions, dispatch inputs, success conditions, or production
observation budgets are changed for this experiment.

## Captured A, advancing branch B

Use the consumer PR's source branch. Prepare an empty descendant B locally;
identical file trees keep this experiment about commit identity and check
attribution. Do not push B until the observer has captured the native parent A.

```bash
set -euo pipefail
repo=outliner-online/outliner
branch=fix/docker-negative-source-6119-20261212
source_a=$(git rev-parse HEAD)
source_b=$(git commit-tree "$(git rev-parse "$source_a^{tree}")" -p "$source_a" -m 'Exercise source advance after native Docker parent capture')
git diff --exit-code "$source_a" "$source_b"
git push origin "$source_a:refs/heads/$branch"
dispatched_after=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh workflow run ci-infrastructure.yml --repo "$repo" --ref "$branch" -f include_docker_suite=true
```

This is the existing standalone infrastructure route with its normal Docker suite
selected. GitHub's native parent run captures A as `head_sha`. Its manual workflow
and branch concurrency key differs from ordinary PR CI, so updating the PR to B
does not cancel that manual A run. The production Docker parent job and shipped
`verify-server-debug-image-negative-gates.mjs` remain unchanged. This avoids a
second application matrix competing with B's ordinary PR CI for the same runner
capacity; all parent observation bounds remain unchanged.

Discover the one new parent, allowing a short bounded discovery poll if needed:

```bash
mkdir -p job_logs/native-6119
gh api --method GET "repos/$repo/actions/workflows/ci-infrastructure.yml/runs" \
  -f event=workflow_dispatch -f branch="$branch" -f head_sha="$source_a" -f per_page=100 \
  | tee job_logs/native-6119/parent-discovery.json >/dev/null
parent_run=$(node -e '
  const fs = require("node:fs");
  const rows = JSON.parse(fs.readFileSync("job_logs/native-6119/parent-discovery.json", "utf8"))
    .workflow_runs.filter(run => run.created_at >= process.argv[1]);
  if (rows.length !== 1) throw new Error("ambiguous or missing parent");
  process.stdout.write(String(rows[0].id));
' "$dispatched_after")
```

Start this bounded, read-only observer in a separate process. It requires an
already authenticated `gh` reader with access to the repository's check API;
there is no additional permission in any workflow. Start the process before
pushing B and wait for its `READY` line.

```bash
node scripts/tests/capture-docker-negative-attribution.mjs \
  "$parent_run" 1 "$source_a" "$source_b" "$branch" \
  job_logs/native-6119/attribution.json
```

While the observer is waiting, fast-forward the remote branch normally:

```bash
git push origin "$source_b:refs/heads/$branch"
```

The observer records the native parent A before the move, the actual Git ref B
after the move, and each child created afterward. If a child was already created
before that observed move, the experiment is inconclusive; do not claim the
A-to-B acceptance case. Use a fresh run without altering or deleting failed
ordinary CI evidence.

For each of the three scenarios, the observer captures the child run/attempt,
native job and check ID, the actual workflow-commit check view containing that
check, and the complete B check view without it. These reads happen while the
child still exists. An in-progress check is enough to establish its immutable
commit attribution; its eventual native failure is separately required below.
The observer never dispatches, deletes, approves, or fabricates a run. Missing or
changing partial check collections do not count as absence of a check on B.

## Reconcile the terminal parent verdict

Wait for the native `Verify server debug-image failures remain blocking` job.
Both its dispatch/observe step and evidence upload must succeed. Preserve its
exact-attempt Jobs API response and download the actual evidence artifact:

```bash
gh api --paginate --jq '@json' \
  "repos/$repo/actions/runs/$parent_run/attempts/1/jobs?per_page=100" \
  | node -e 'const fs=require("node:fs"); console.log(JSON.stringify(fs.readFileSync(0,"utf8").trim().split(/\r?\n/).map(JSON.parse),null,2));' | tee job_logs/native-6119/parent-jobs.json >/dev/null
gh run download "$parent_run" --repo "$repo" \
  --name server-debug-image-negative-gates --dir job_logs/native-6119/parent-evidence
gh api --paginate --jq '@json' "repos/$repo/commits/$source_b/check-runs?filter=all&per_page=100" \
  | node -e 'const fs=require("node:fs"); console.log(JSON.stringify(fs.readFileSync(0,"utf8").trim().split(/\r?\n/).map(JSON.parse),null,2));' | tee job_logs/native-6119/newer-checks-after.json >/dev/null
```

The parent artifact must contain exactly `build-failure`, `native-smoke-failure`
and `offline-smoke-failure`. For each row independently compare:

- `sourceSha` equals A, and `Verify immutable source revision A` succeeded.
- `runId`, `runAttempt`, job ID, and `headSha` match the observer's actual child.
- The workflow and native debug job failed, while the control assertion and
  control-evidence upload succeeded. The intended build/native/offline step has
  its scenario-specific failure; skipped steps remain explicitly skipped.
- The corresponding check ID was observed on that child's workflow SHA, never
  on B. Inspect the commit-check API records, not only the PR rollup.

The production parent records verified terminal outcomes before deleting its
own verified diagnostic runs. This experiment does not disable that behavior.
Absence of a check after deletion alone is insufficient proof: retain the live
commit-check snapshots and correlate their exact IDs with terminal evidence.

## Unchanged head and genuine ordinary failure

The ordinary PR CI triggered by B provides the unchanged-head positive control;
leave B fixed through its complete Docker parent job. Its three native evidence
rows must all name B as `sourceSha` with the expected failure outcomes. A second
standalone infrastructure invocation on a fixed branch is also supported if no
PR run exists, but it does not replace the implementation PR's ordinary CI.

To demonstrate ordinary Docker failure propagation, use a separate temporary
branch from the reviewed consumer commit. Add an invalid Docker instruction to
`server/Dockerfile`, commit it, and dispatch the existing normal Docker workflow:

```bash
gh workflow run ci-docker-build.yml --repo outliner-online/outliner \
  --ref verification/ordinary-docker-failure-6119 \
  -f debug-verification-scenario=normal
```

Require the real `Build server image` job's `Build server image` step and the
workflow to fail. Do not alter `continue-on-error`, replace the builder, or remove
that ordinary failure from GitHub. The normal job and the existing caller's
failure propagation are unchanged by this fix. Keep the temporary failing source
out of the implementation PR.

## Contradictory and missing evidence controls

The infrastructure job runs the production parent entry function through its
GitHub boundary with moved/unchanged source, wrong source, wrong run or attempt,
missing terminal steps, contradictory success/failure, ambiguous discovery, and
recording failure controls. These are controlled boundary regressions, not claims
that GitHub itself returned those malformed responses.

```bash
bash scripts/run-env-tests.sh --isolated \
  env-server-debug-negative-gate-evidence-6f53a10c.spec.ts \
  env-server-debug-source-binding-6119c0de.spec.ts
node --test scripts/tests/server-debug-source-revision.test.cjs
```

A negative control must emit no verified record and perform no DELETE for the
unverified run. Preserve #6105's exact-attempt terminal observation and its
existing shared deadline. The extracted producer check additionally executes
against real local Git A/B checkouts and rejects the wrong source revision.
