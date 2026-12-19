"""Exercise the workflow shell and supervisor with controlled process outcomes."""
import os
import re
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import textwrap
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / ".github/workflows/ci-infrastructure.yml").read_text()
STEP = textwrap.dedent(WORKFLOW.split("      - name: Exercise real isolated package acquisition")[1]
                       .split("        run: |\n")[1].split("      - name:")[0])

def workflow_env():
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    return {**os.environ, "GIT_DIR": str(ROOT / ".git"), "EXPECTED_SOURCE_SHA": head,
            "SAME_REPO_PR": "true", "GITHUB_RUN_ID": "12345", "GITHUB_RUN_ATTEMPT": "2"}


# Only the isolated ENV command is replaced. No Docker or acquisition claim.
CONSUMER = """
set -eu
test "$1" = --isolated
test "$2" = env-direct-runner-os-acquisition-5921b0ad.spec.ts
echo sensitive-raw-output
IFS=, read -ra cases <<< "$DIRECT_RUNNER_OS_SCENARIOS"
if [[ "$DIRECT_RUNNER_OS_SCENARIOS" = *microsoft-unrelated-403* ]]; then
    cases+=(nonroot-unavailable microsoft-input-missing microsoft-input-corrupt microsoft-input-expired)
fi
event() {
    printf '{"scenario":"%s","phase":"%s","time":123,"status":%s,"reason":%s,"evidence":%s}\\n' "$name" "$1" "$code" "$reason" "$evidence" >> "$DIRECT_RUNNER_OS_JOURNAL"
}
for name in "${cases[@]}"; do
    code=0
    evidence='{"elapsed":123}'
    case "$name" in
        slow) code=124 ;;
        unavailable|nonroot-unavailable) code=100 ;;
        missing) code=1 ;;
        microsoft-input-*|prepared-inputs-*|missing-unusable-browser) code=80 ;;
    esac
    if [[ "$name" = success && "$CASE" = omit ]]; then continue; fi
    reason=null
    event create
    event start
    event download-first
    if [[ "$name" = nonroot-* && "$name" != nonroot-playwright-slow ]]; then
        event cold-install
        event ubuntu-index
        event apt-install
        if [[ "$name" = nonroot-unavailable || "$CASE" = unavailable ]]; then
            code=100
            event ubuntu-lsof-unavailable
        else
            event ubuntu-lsof-served
            event lsof-installed
            event packages-verified
            event ready
        fi
    fi
    if [[ "$name" = success ]]; then
        case "$CASE" in
            unfinished) continue ;;
            wrong) code=1 ;;
            cancel)
                trap '' TERM
                echo $$ > ready
                exec sleep 60 ;;
        esac
    fi
    case "$name" in
        microsoft-input-*) reason='"microsoft-admission"' ;;
        prepared-inputs-*) reason='"prepared-inputs"' ;;
        missing-unusable-browser)
            reason='"prepared-browser"'
            if [[ "$CASE" = untrusted ]]; then reason='"sensitive-raw-output"'; fi
            if [[ "$CASE" = unknown ]]; then reason='"unknown-fixture-failure"'; fi ;;
    esac
    if [[ "$name" = nonroot-unavailable && "$CASE" = false-ready ]]; then event ready; fi
    if [[ "$name" = nonroot-success && "$CASE" = late ]]; then evidence='{"elapsed":610000}'; fi
    event exit
    reason=null
    if [[ "$name" = nonroot-success && "$CASE" != no-proof ]]; then
        evidence='{"uid":1001,"owner":1001,"revision":1520,"locked":1520}'
        if [[ "$CASE" = mismatch ]]; then evidence='{"uid":1001,"owner":0,"revision":1520,"locked":1519}'; fi
        event authenticated
    fi
    event passed
    if [[ "$name" = success && "$CASE" = duplicate ]]; then event passed; fi
done
if [[ "$DIRECT_RUNNER_OS_SCENARIOS" = success,* ]]; then
    case "$CASE" in
        nonzero) exit 17 ;;
        orphan) sleep 60 & ;;
    esac
fi
"""


class Workflow(unittest.TestCase):
    def launch(self, case):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "scripts").mkdir()
        (self.root / "scripts/ci").symlink_to(ROOT / "scripts/ci")
        (self.root / "scripts/run-env-tests.sh").write_text(CONSUMER)
        (self.root / "job_logs").mkdir()
        (self.root / "job_logs/direct-runner-fixture-build.json").write_text('{"outcome":"success","exitCode":0}')
        env = {**workflow_env(), "CASE": case}
        if case in ("fork", "push"):
            env.update(SAME_REPO_PR="false", GITHUB_EVENT_NAME="pull_request" if case == "fork" else "push",
                       GITHUB_SHA=env["EXPECTED_SOURCE_SHA"])
        if case == "wrong-head":
            env["EXPECTED_SOURCE_SHA"] = "0" * 40
        if case == "launch":
            # The real step can start, but its ENV launcher cannot resolve bash.
            for command in ("node", "mkdir", "python3", "git"):
                (self.root / command).symlink_to(shutil.which(command))
            env["PATH"] = str(self.root)
        return subprocess.Popen([shutil.which("bash"), "-c", STEP], cwd=self.root, env=env,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def test_native_process_and_results_are_independent_requirements(self):
        job = WORKFLOW.split("  direct-runner-os-regression:\n")[1].split("  direct-runner-os-provisioning-failure:")[0]
        self.assertEqual(re.findall(r"(?m)^    if: (.*)$", job), ["inputs.run_acquisition != 'false'"])
        self.assertIn("    steps:\n      - name: Checkout code\n        uses: actions/checkout@v7\n", job)
        same = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository"
        source = "${{ " + same + " && github.event.pull_request.head.sha || github.sha }}"
        self.assertEqual(re.findall(r"(?m)^          (?:ref|EXPECTED_SOURCE_SHA): (.+)$", job), [source, source])
        self.assertIn("          SAME_REPO_PR: ${{ " + same + " }}\n", job)
        for case, evidence in [
            ("fork", "aggregate=passed"), ("push", "aggregate=passed"),
            ("late", "invalid-or-duplicate-event"), ("false-ready", "invalid-or-duplicate-event"),
            ("wrong-head", "Unexpected direct-runner source"),
            ("no-proof", "outcome=missing-proof"), ("mismatch", "invalid-or-duplicate-event"),
            ("unavailable", "scenario=nonroot-success outcome=unexpected-exit"),
            ("launch", "scenario=success outcome=launch-failed phase=pending"),
            ("complete", "group=4"), ("orphan", "outcome=orphaned-worker"), ("nonzero", "process_exit=17 outcome=failed"),
            ("unfinished", "scenario=success outcome=incomplete phase=download-first"),
            ("omit", "scenario=success outcome=incomplete phase=pending"),
            ("untrusted", "invalid-or-duplicate-event"), ("unknown", "reason=unknown-fixture-failure"),
            ("duplicate", "scenario=success invalid-transition"), ("wrong", "native_exit=1 "),
        ]:
            with self.subTest(case=case):
                proc = self.launch(case)
                output = proc.communicate(timeout=10)[0]
                success = case in ("complete", "fork", "push")
                self.assertEqual(proc.returncode, 0 if success else 1, output)
                self.assertIn(evidence, output)
                self.assertNotIn("sensitive-raw-output", output)
                self.assertEqual(output.count("AC_TEST_START "), int(case not in ("wrong-head", "fork", "push")))
                self.assertEqual(output.count("AC_TEST_PASS "), int(case == "complete"))
                if success:
                    head = workflow_env()["EXPECTED_SOURCE_SHA"]
                    marker = "AC_TEST" if case == "complete" else "DEFAULT_SOURCE"
                    start = f"{marker}_START nonroot-success {head} 12345 2"
                    end = (f"{marker}_PASS nonroot-success {head} 12345 2 source=authenticated uid=1001 "
                           "cache_owner=1001 firefox_revision=1520 locked_revision=1520 launched=true")
                    body = output.split(start)[1].split(end)[0]
                    self.assertIn(end, output)
                    self.assertIn("control=nonroot-unavailable aggregate=failed", body)
                    cases = re.findall(r"([\w-]+): elapsed=123ms exit=0", body)
                    self.assertEqual(len(cases), 27)
                    self.assertEqual(len(set(cases)), 27)
                    self.assertEqual(output.count("phase=passed"), 31)
                    self.assertEqual(output.count("process_exit=0 outcome=passed"), 4)
                if case == "unfinished":
                    self.assertIn("process_exit=0 outcome=failed", output)

    def test_cancel_during_download(self):
        proc = self.launch("cancel")
        deadline = time.monotonic() + 5
        while not (self.root / "ready").exists() and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue((self.root / "ready").exists())
        proc.send_signal(signal.SIGTERM)
        output = proc.communicate(timeout=4)[0]
        self.assertEqual(proc.returncode, 1, output)
        log = (self.root / "job_logs/direct-runner-os-regression-1.log").read_text()
        self.assertIn("scenario=success outcome=cancelled phase=download-first", log)
        self.assertNotIn("sensitive-raw-output", log)
        with self.assertRaises(ProcessLookupError):
            os.kill(int((self.root / "ready").read_text()), 0)
