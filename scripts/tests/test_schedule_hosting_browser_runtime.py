"""Regression coverage for the standalone Schedule Hosting browser boundary."""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
WRAPPER = ROOT / "scripts/run-schedule-page-hosting-contract.sh"


class ScheduleHostingBrowserRuntime(unittest.TestCase):
    def browser_setup_script(self):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        step = workflow.split("      - name: Install locked dependencies and emulator tools\n", 1)[1]
        step = step.split("\n      - name:", 1)[0]
        run = step.split("        run: |\n", 1)[1]
        return "\n".join(line[10:] if line.startswith("          ") else line
                         for line in run.splitlines())

    def run_dependency_failure_scenario(self, setup_script, directory):
        directory = Path(directory)
        directory.mkdir(parents=True, exist_ok=True)
        marker = Path(directory) / "contract-ran"
        resolver = Path(directory) / "apt-get"
        resolver.write_text("#!/bin/sh\nexit 42\n")
        resolver.chmod(0o755)

        commands = [line.strip() for line in setup_script.splitlines()
                    if line.strip() and not line.lstrip().startswith("#")]
        requires_resolution = any(
            command.startswith(("apt-get ", "apt ")) or "install-deps" in command
            or "--with-deps" in command
            for command in commands
        )
        boundary = r'''
set -euo pipefail
set +e
"$1"
dependency_status=$?
set -e
if [[ "$2" == required ]]; then
  exit "$dependency_status"
fi
exec bash "$3" sh -c "touch '$4'"
'''
        result = subprocess.run([
            "bash", "-c", boundary, "schedule-browser-setup", str(resolver),
            "required" if requires_resolution else "independent", str(WRAPPER), str(marker),
        ], cwd=ROOT, env=os.environ.copy(), capture_output=True, text=True)
        return result, marker

    def test_preparation_survives_failed_dependency_resolution(self):
        with tempfile.TemporaryDirectory() as directory:
            setup_script = self.browser_setup_script()
            result, marker = self.run_dependency_failure_scenario(setup_script, Path(directory) / "independent")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(marker.exists())
            self.assertIn("Verified Schedule Hosting Chromium", result.stdout)

    def test_mandatory_dependency_resolution_blocks_preparation(self):
        with tempfile.TemporaryDirectory() as directory:
            setup_script = self.browser_setup_script()
            mandatory_resolution = f"apt-get update\n{setup_script}"
            blocked, blocked_marker = self.run_dependency_failure_scenario(
                mandatory_resolution, directory)
            self.assertEqual(blocked.returncode, 42)
            self.assertFalse(blocked_marker.exists())

    def test_missing_runtime_fails_before_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "contract-ran"
            env = os.environ.copy()
            env["PLAYWRIGHT_BROWSERS_PATH"] = str(Path(directory) / "empty-browser-root")
            result = subprocess.run(["bash", str(WRAPPER), "sh", "-c", f"touch '{marker}'"],
                                    cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(marker.exists())
            self.assertIn("Schedule Hosting browser preparation failed", result.stderr)
            self.assertIn("locked Playwright Chromium is missing", result.stderr)

    def test_unlaunchable_runtime_fails_before_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "contract-ran"
            browser_root = Path(directory) / "browser-root"
            env = os.environ.copy()
            env["PLAYWRIGHT_BROWSERS_PATH"] = str(browser_root)
            executable = Path(subprocess.check_output([
                "node", "-e",
                "process.stdout.write(require('./client/node_modules/playwright').chromium.executablePath())",
            ], cwd=ROOT, env=env, text=True))
            executable.parent.mkdir(parents=True)
            executable.write_text("#!/bin/sh\nexit 42\n")
            executable.chmod(0o755)

            result = subprocess.run(["bash", str(WRAPPER), "sh", "-c", f"touch '{marker}'"],
                                    cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(marker.exists())
            self.assertIn("Schedule Hosting browser preparation failed", result.stderr)
            self.assertIn("could not launch headlessly", result.stderr)
            self.assertNotIn("locked Playwright Chromium is missing", result.stderr)

    @unittest.skipUnless(os.environ.get("SCHEDULE_HOSTING_REAL_CONTRACT") == "1",
                         "runs only in the standalone Hosting contract job")
    def test_verified_executable_reaches_clean_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            browser_root = Path(directory) / "browser-root"
            launches = Path(directory) / "browser-launches"
            source_env = os.environ.copy()
            source_executable = subprocess.check_output([
                "node", "-e",
                "process.stdout.write(require('./client/node_modules/playwright').chromium.executablePath())",
            ], cwd=ROOT, env=source_env, text=True)
            contract_env = source_env.copy()
            contract_env["PLAYWRIGHT_BROWSERS_PATH"] = str(browser_root)
            verified_executable = Path(subprocess.check_output([
                "node", "-e",
                "process.stdout.write(require('./client/node_modules/playwright').chromium.executablePath())",
            ], cwd=ROOT, env=contract_env, text=True))
            verified_executable.parent.mkdir(parents=True)
            verified_executable.write_text(
                "#!/bin/sh\n"
                f"printf '%s\\n' \"$0\" >> {shlex.quote(str(launches))}\n"
                f"exec {shlex.quote(source_executable)} \"$@\"\n",
            )
            verified_executable.chmod(0o755)

            result = subprocess.run([
                "bash", str(WRAPPER), "bash", str(ROOT / "scripts/test-schedule-page-hosting.sh"),
            ], cwd=ROOT, env=contract_env, text=True)
            self.assertEqual(result.returncode, 0)
            observed = launches.read_text().splitlines()
            self.assertGreaterEqual(len(observed), 2, "expected preparation and contract browser launches")
            self.assertEqual(set(observed), {str(verified_executable)})

    def test_workflow_never_installs_ubuntu_browser_dependencies(self):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        setup_script = self.browser_setup_script()
        self.assertNotIn("apt-get", setup_script)
        self.assertNotRegex(setup_script, r"(^|\s)apt(\s|$)")
        self.assertNotIn("--with-deps", workflow)
        self.assertNotIn("install-deps", workflow)
        self.assertIn("test_verified_executable_reaches_clean_contract", workflow)
        self.assertIn('"$GITHUB_SHA"', workflow)
        self.assertNotIn("git rev-parse", workflow)


if __name__ == "__main__":
    unittest.main()
