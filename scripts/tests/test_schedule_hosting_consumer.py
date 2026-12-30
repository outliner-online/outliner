"""Replay the required Bash step in the authenticated job container with one fault at a time."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

from scripts.tests.test_schedule_hosting_browser_runtime import ROOT, workflow_script


class ScheduleHostingConsumer(unittest.TestCase):
    def run_contract_step(self, cwd, **environment):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        script = workflow_script(workflow, "Verify real private Hosting and Functions boundary")
        with tempfile.TemporaryDirectory() as runner_temp:
            result = subprocess.run(
                ["bash", "-c", script], cwd=cwd,
                env={**os.environ, "RUNNER_TEMP": runner_temp, **environment},
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            )
            self.assertEqual(result.returncode, 1, result.stdout)
            return re.sub(r"\x1b\[[0-9;]*m", "", result.stdout)

    def test_missing_java_stops_the_step(self):
        with tempfile.TemporaryDirectory() as empty_home:
            output = self.run_contract_step(ROOT, JAVA_HOME=empty_home)
        self.assertIn("requires the image-owned Java on PATH", output)
        self.assertNotIn("Verified Schedule Hosting Chromium", output)
        print("Empty JAVA_HOME directory: contract step exited 1 before Chromium")

    def test_unusable_java_stops_the_step(self):
        output = self.run_contract_step(ROOT, JAVA_TOOL_OPTIONS="-XX:NotARealJvmOption")
        self.assertIn("Unrecognized VM option", output)
        self.assertNotIn("Verified Schedule Hosting Chromium", output)
        print("JVM startup failure: contract step exited 1 before Chromium")

    def prepare_broken_rewrite(self, checkout):
        # scripts/test.sh requires each spec's realpath to be inside this client.
        # Copy the sources so only the dependency trees need symlinks.
        for name in ("client", "functions", "scripts", "shared"):
            shutil.copytree(ROOT / name, checkout / name, symlinks=True,
                            ignore=shutil.ignore_patterns("node_modules", "__pycache__", "test-results"))
        for name in ("node_modules", "client/node_modules", "functions/node_modules", "shared/node_modules"):
            (checkout / name).symlink_to(ROOT / name)
        for name in (".firebase-tools-version", "firebase.emulator.json", "firestore.rules",
                     "firestore.indexes.json", "package.json", "dprint.json"):
            shutil.copy2(ROOT / name, checkout / name)

        config = json.loads((ROOT / "firebase.json").read_text())
        rewrite, = [rule for rule in config["hosting"]["rewrites"] if rule["source"] == "/api/list-schedules"]
        self.assertEqual(rewrite["function"], "listSchedules")
        rewrite["function"] = "health"  # The real GET-only function rejects the schedule POST.
        (checkout / "firebase.json").write_text(json.dumps(config))

    def test_broken_rewrite_fails_the_real_browser_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            checkout = Path(directory)
            self.prepare_broken_rewrite(checkout)
            output = self.run_contract_step(checkout)

        self.assertIn("Verified Schedule Hosting Java 21.0.13.1+2-LTS", output)
        self.assertIn("Verified Schedule Hosting Chromium", output)
        self.assertIn("sch-standalone-hosting-contract-a43ce270.spec.ts", output)
        self.assertIn("Received: 405", output)
        self.assertIn("Script exited unsuccessfully (code 1)", output)
        self.assertIn("FAILED (failures=1)", output)
        print("Broken list-schedules rewrite: Playwright received 405, Firebase and contract step exited 1")
