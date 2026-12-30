"""Regression coverage for the standalone Schedule Hosting browser boundary."""
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
WRAPPER = ROOT / "scripts/run-schedule-page-hosting-contract.sh"
JOB = ROOT / "scripts/run-schedule-page-hosting-job.sh"
UNAVAILABLE_BIN = ROOT / "scripts/tests/fixtures/schedule-browser-unavailable-bin"


def workflow_script(workflow, name):
    step = f"      - name: {name}\n        shell: bash\n        run: |\n"
    if workflow.count(step) != 1:
        raise AssertionError(f"Expected exactly one Bash step named {name}")
    lines = []
    for line in workflow.split(step, 1)[1].splitlines():
        if line.startswith("          ") or not line:
            lines.append(line)
        else:
            break
    return textwrap.dedent("\n".join(lines))


class ScheduleHostingBrowserRuntime(unittest.TestCase):
    def dependency_failure(self, directory):
        marker = Path(directory) / "resolver-ran"
        env = os.environ.copy()
        env["PATH"] = f"{UNAVAILABLE_BIN}:{env['PATH']}"
        env.setdefault("PLAYWRIGHT_BROWSERS_PATH", str(Path(directory) / "browser-root"))
        env["SCHEDULE_HOSTING_DEPENDENCY_PROBE_MARKER"] = str(marker)
        command = [str(ROOT / "client/node_modules/.bin/playwright"), "install-deps", "chromium"]
        return command, env, marker

    def assert_workflow_setup_sequence(self, workflow):
        steps = []
        for line in workflow.splitlines():
            if line.startswith("      - uses:"):
                steps.append(f"uses:{line.split(':', 1)[1].strip()}")
            elif line.startswith("      - name:"):
                name = line.split(":", 1)[1].strip()
                steps.append(f"name:{name}")
        self.assertEqual(steps, [
            "uses:actions/checkout@v7",
            "uses:actions/setup-node@v7",
            "name:Verify image Java with cold caches and Temurin sources unavailable",
            "name:Install locked dependencies and emulator tools",
            "name:Verify browser preparation and failure propagation",
            "name:Verify real private Hosting and Functions boundary",
            "name:Check Java and real contract failure propagation",
        ])

    def run_workflow_install_script(self, workflow, directory):
        directory = Path(directory)
        directory.mkdir()
        fake_bin = directory / "bin"
        fake_bin.mkdir()
        installer_marker = directory / "installer-ran"
        unexpected_marker = directory / "unexpected-command"
        firebase_package = f"firebase-tools@{(ROOT / '.firebase-tools-version').read_text().strip()}"
        expected_npm = [
            ["ci", "--no-audit", "--no-fund"],
            ["ci", "--prefix", "client", "--no-audit", "--no-fund"],
            ["ci", "--prefix", "functions", "--no-audit", "--no-fund"],
            ["install", "--prefix", f"{directory}/firebase-tools", "--no-audit", "--no-fund",
             firebase_package],
        ]
        (fake_bin / "npm").write_text(
            "#!/usr/bin/env python3\n"
            "import os\n"
            "from pathlib import Path\n"
            "import sys\n"
            f"expected = {expected_npm!r}\n"
            "arguments = sys.argv[1:]\n"
            "if arguments in expected:\n"
            "    raise SystemExit(0)\n"
            "Path(os.environ['SCHEDULE_UNEXPECTED_COMMAND_MARKER']).write_text(' '.join(arguments))\n"
            "raise SystemExit(42)\n"
        )
        (fake_bin / "bash").write_text(
            "#!/bin/sh\n"
            'if [ "$#" -ne 1 ] || [ "$1" != scripts/ci/install-schedule-hosting-browser.sh ]; then\n'
            '  printf "%s\\n" "$*" > "$SCHEDULE_UNEXPECTED_COMMAND_MARKER"\n'
            "  exit 42\n"
            "fi\n"
            'printf "%s\\n" "$*" > "$SCHEDULE_INSTALLER_MARKER"\n'
            "exit 0\n"
        )
        for command in ["apt", "apt-get"]:
            (fake_bin / command).write_text(
                "#!/bin/sh\n"
                f'printf "%s\\n" "{command} $*" > "$SCHEDULE_UNEXPECTED_COMMAND_MARKER"\n'
                "exit 42\n"
            )
        for executable in fake_bin.iterdir():
            executable.chmod(0o755)

        env = os.environ.copy()
        env["PATH"] = f"{fake_bin}:{env['PATH']}"
        env["RUNNER_TEMP"] = str(directory)
        env["GITHUB_PATH"] = str(directory / "github-path")
        env["SCHEDULE_INSTALLER_MARKER"] = str(installer_marker)
        env["SCHEDULE_UNEXPECTED_COMMAND_MARKER"] = str(unexpected_marker)
        result = subprocess.run(
            ["/bin/bash", "-c", workflow_script(workflow, "Install locked dependencies and emulator tools")],
            cwd=ROOT, env=env, capture_output=True, text=True,
        )
        return result, installer_marker, unexpected_marker

    def test_preparation_survives_failed_dependency_resolution(self):
        with tempfile.TemporaryDirectory() as directory:
            resolver, env, resolver_marker = self.dependency_failure(directory)
            marker = Path(directory) / "contract-ran"
            result = subprocess.run([
                "bash", str(JOB), *resolver, "--", "sh", "-c", f"touch '{marker}'",
            ], cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(resolver_marker.exists(), result.stderr)
            self.assertIn("update", resolver_marker.read_text())
            self.assertIn("continuing with the prebuilt runtime", result.stderr)
            self.assertTrue(marker.exists())
            self.assertIn("Verified Schedule Hosting Chromium", result.stdout)

    def test_regression_if_dependency_resolution_becomes_mandatory(self):
        with tempfile.TemporaryDirectory() as directory:
            resolver, env, resolver_marker = self.dependency_failure(directory)
            contract_marker = Path(directory) / "contract-ran"
            mutant_root = Path(directory) / "mutant-repository"
            (mutant_root / "scripts/ci").mkdir(parents=True)
            (mutant_root / "client").symlink_to(ROOT / "client", target_is_directory=True)
            for relative in [
                "scripts/run-schedule-page-hosting-job.sh",
                "scripts/run-schedule-page-hosting-contract.sh",
                "scripts/ci/prepare-schedule-hosting-browser.cjs",
            ]:
                destination = mutant_root / relative
                shutil.copy2(ROOT / relative, destination)

            installer = (ROOT / "scripts/ci/install-schedule-hosting-browser.sh").read_text()
            optional = (
                'if [[ $# -gt 0 ]] && ! "$@"; then\n'
                '  echo "Optional Chromium dependency check failed; continuing with the prebuilt runtime." >&2\n'
                "fi"
            )
            mandatory = 'if [[ $# -gt 0 ]]; then\n  "$@"\nfi'
            self.assertIn(optional, installer)
            mutated_installer = mutant_root / "scripts/ci/install-schedule-hosting-browser.sh"
            mutated_installer.write_text(installer.replace(optional, mandatory))

            blocked = subprocess.run([
                "bash", str(mutant_root / "scripts/run-schedule-page-hosting-job.sh"),
                *resolver, "--", "sh", "-c", f"touch '{contract_marker}'",
            ], cwd=mutant_root, env=env, capture_output=True, text=True)
            self.assertNotEqual(blocked.returncode, 0)
            self.assertTrue(resolver_marker.exists(), blocked.stderr)
            self.assertFalse(contract_marker.exists())
            self.assertIn("Controlled Ubuntu dependency resolution failure", blocked.stderr)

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

    def test_workflow_pulls_only_the_verified_digest_with_read_permissions(self):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        self.assertTrue(workflow.startswith("name: Schedule standalone Hosting contract\n"))
        self.assertIn("on:\n  pull_request:\n  push:\n    branches: [main]\n", workflow)
        self.assertIn("permissions:\n  contents: read\n\njobs:\n  schedule-hosting-page:\n", workflow)
        self.assertEqual(len(re.findall(r"^\s*permissions:", workflow, re.MULTILINE)), 2)
        self.assertIn(
            "    permissions:\n      contents: read\n      packages: read\n"
            "    container:\n      image: ghcr.io/outliner-online/outliner@sha256:"
            "db596c814ffc7e4ac1fcee88f0582bc46ee6a452019f0b8ab7caed2d28eda104\n"
            "      credentials:\n        username: ${{ github.actor }}\n        password: ${{ github.token }}\n",
            workflow,
        )
        self.assertEqual(workflow.count("github.token"), 1)
        self.assertNotIn("secrets.", workflow)
        self.assertIn("persist-credentials: false", workflow)
        self.assertIn("node-version: '22'", workflow)
        self.assertNotIn("setup-java", workflow)
        self.assertNotIn("continue-on-error", workflow)
        self.assertNotRegex(workflow, r"(?m)^\s*if:")
        self.assertIn("--add-host=api.adoptium.net:127.0.0.1", workflow)
        gate = workflow_script(workflow, "Verify image Java with cold caches and Temurin sources unavailable")
        self.assertIn("release-assets.githubusercontent.com", gate)
        self.assertIn("bash /usr/local/bin/verify-schedule-hosting-java\n", gate)
        self.assertIn('test "$JAVA_HOME" = /opt/java/openjdk', gate)
        contract = workflow_script(workflow, "Verify real private Hosting and Functions boundary")
        self.assertIn('RUNNER_TOOL_CACHE="$(mktemp -d', contract)
        self.assertIn('FIREBASE_EMULATORS_PATH="$(mktemp -d', contract)
        self.assertIn("SCHEDULE_HOSTING_REAL_CONTRACT=1", contract)
        self.assertIn("scripts.tests.test_schedule_hosting_consumer -v", workflow)

    def test_workflow_never_installs_ubuntu_browser_dependencies(self):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        self.assert_workflow_setup_sequence(workflow)
        inserted_prerequisite = workflow.replace(
            "      - name: Install locked dependencies and emulator tools\n",
            "      - name: Mandatory browser OS dependencies\n"
            "        run: resolve-browser-dependencies\n"
            "      - name: Install locked dependencies and emulator tools\n",
        )
        with self.assertRaises(AssertionError):
            self.assert_workflow_setup_sequence(inserted_prerequisite)
        inserted_before_contract = workflow.replace(
            "      - name: Verify real private Hosting and Functions boundary\n",
            "      - name: Mandatory browser OS dependencies\n"
            "        run: resolve-browser-dependencies\n"
            "      - name: Verify real private Hosting and Functions boundary\n",
        )
        with self.assertRaises(AssertionError):
            self.assert_workflow_setup_sequence(inserted_before_contract)
        self.assertIn("client/node_modules/.bin/playwright install-deps chromium", workflow)
        self.assertIn("schedule-browser-unavailable-bin", workflow)
        self.assertIn("scripts/run-schedule-page-hosting-job.sh", workflow)
        self.assertIn("test_verified_executable_reaches_clean_contract", workflow)
        self.assertIn('"$GITHUB_SHA"', workflow)
        self.assertNotIn("git rev-parse", workflow)

    def test_same_step_mandatory_package_retrieval_blocks_browser_setup(self):
        workflow = (ROOT / ".github/workflows/ci-schedule-hosting-page.yml").read_text()
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            unchanged, installer_marker, unexpected_marker = self.run_workflow_install_script(
                workflow, directory / "unchanged",
            )
            self.assertEqual(unchanged.returncode, 0, unchanged.stderr)
            self.assertIn("scripts/ci/install-schedule-hosting-browser.sh",
                          installer_marker.read_text())
            self.assertFalse(unexpected_marker.exists())

            mutations = {
                "npm": ("npm exec fetch-browser-packages", "exec fetch-browser-packages"),
                "apt": ("apt update", "apt update"),
                "apt-get": ("apt-get update", "apt-get update"),
            }
            for name, (command, expected) in mutations.items():
                with self.subTest(command=name):
                    mutated = workflow.replace(
                        "          bash scripts/ci/install-schedule-hosting-browser.sh\n",
                        f"          {command}\n"
                        "          bash scripts/ci/install-schedule-hosting-browser.sh\n",
                    )
                    blocked, installer_marker, unexpected_marker = self.run_workflow_install_script(
                        mutated, directory / f"mutated-{name}",
                    )
                    self.assertEqual(blocked.returncode, 42, blocked.stderr)
                    self.assertEqual(unexpected_marker.read_text().strip(), expected)
                    self.assertFalse(installer_marker.exists())


if __name__ == "__main__":
    unittest.main()
