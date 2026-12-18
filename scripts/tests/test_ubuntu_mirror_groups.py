"""Exercise the workflow shell and supervisor with controlled process outcomes."""
import os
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

# Only the isolated ENV command is replaced. No Docker or acquisition claim.
CONSUMER = """
set -eu
test "$1" = --isolated
test "$2" = env-direct-runner-os-acquisition-5921b0ad.spec.ts
echo sensitive-raw-output
IFS=, read -ra cases <<< "$DIRECT_RUNNER_OS_SCENARIOS"
if [[ "$DIRECT_RUNNER_OS_SCENARIOS" = *microsoft-unrelated-403* ]]; then
    cases+=(microsoft-input-missing microsoft-input-corrupt microsoft-input-expired)
fi
event() {
    printf '{"scenario":"%s","phase":"%s","time":123,"status":%s,"reason":%s}\\n' "$name" "$1" "$code" "$reason" >> "$DIRECT_RUNNER_OS_JOURNAL"
}
for name in "${cases[@]}"; do
    code=0
    case "$name" in
        slow) code=124 ;;
        unavailable) code=100 ;;
        missing) code=1 ;;
        microsoft-input-*|prepared-inputs-*|missing-unusable-browser) code=80 ;;
    esac
    if [[ "$name" = success && "$CASE" = omit ]]; then continue; fi
    reason=null
    event create
    event start
    event download-first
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
    event exit
    reason=null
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
        env = {**os.environ, "CASE": case}
        if case == "launch":
            # The real step can start, but its ENV launcher cannot resolve bash.
            for command in ("node", "mkdir", "python3"):
                (self.root / command).symlink_to(shutil.which(command))
            env["PATH"] = str(self.root)
        return subprocess.Popen([shutil.which("bash"), "-c", STEP], cwd=self.root, env=env,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def test_native_process_and_results_are_independent_requirements(self):
        for case, evidence in [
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
                self.assertEqual(proc.returncode, 0 if case == "complete" else 1, output)
                self.assertIn(evidence, output)
                self.assertNotIn("sensitive-raw-output", output)
                if case == "complete":
                    self.assertEqual(output.count("phase=passed"), 30)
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
