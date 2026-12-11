"""Regression coverage for the standalone Schedule Hosting browser boundary."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
WRAPPER = ROOT / "scripts/run-schedule-page-hosting-contract.sh"


class ScheduleHostingBrowserRuntime(unittest.TestCase):
    def test_preparation_survives_failed_dependency_resolution(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "contract-ran"
            command = ["bash", str(WRAPPER), "sh", "-c", f"touch '{marker}'"]
            # `false` represents unavailable per-job dependency resolution.
            result = subprocess.run(["bash", "-c", "false || exec \"$@\"", "test", *command],
                                    cwd=ROOT, env=os.environ.copy(), capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(marker.exists())
            self.assertIn("Verified Schedule Hosting Chromium", result.stdout)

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

    def test_workflow_never_installs_ubuntu_browser_dependencies(self):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        self.assertNotIn("--with-deps", workflow)
        self.assertNotIn("install-deps", workflow)
        self.assertIn("scripts/run-schedule-page-hosting-contract.sh", workflow)
        self.assertIn('"$GITHUB_SHA"', workflow)
        self.assertNotIn("git rev-parse", workflow)


if __name__ == "__main__":
    unittest.main()
