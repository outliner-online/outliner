"""Feed controlled failures through the actual TypeScript journal and workflow step."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from test_ubuntu_mirror_groups import ROOT, STEP, workflow_env

# The isolated temporary spec uses the production producers and real Vitest
# assertions. It has no Docker consumer, network, or successful acquisition.
SPEC = r"""
import { expect, test } from "vitest";
import { checkScenario, fixtureImage, provisioningTime, record, recordAcquisition, recordExit, verifyFixture } from "./diagnostics";

const secret = "https://fixture-user:private-marker@example.invalid/sensitive-detail";
const names = process.env.DIRECT_RUNNER_OS_SCENARIOS!.split(",");
record("group", "preflight");
if (names.includes("success")) {
    for (const [name, code, line, check] of [
        ["success", 0, secret, () => expect(secret).toContain("INDEPENDENT_BROWSER_EXECUTED")],
        ["observed-lookalike-rejected", 0, secret, () => expect(secret).toContain("stage=ready exit=0")],
        ["observed-total-failure-no-legacy", 80, "FIXTURE_PROVISIONING_FAILURE offline prerequisite transaction",
            () => expect(80).toBe(0)],
        ["observed-partial-fallback", 80, "FIXTURE_PROVISIONING_FAILURE " + secret, () => expect(80).toBe(0)],
        ["missing", 1, secret, () => expect(secret).not.toContain("private-marker")],
        ["missing-unusable-browser", 80, "FIXTURE_PROVISIONING_FAILURE prepared browser launch",
            () => expect(620000).toBeLessThan(610000)],
        ["unavailable", 100, secret, () => { throw new Error(secret); }],
    ] as const) {
        test(name, () => checkScenario(name, async () => {
            record(name, "create");
            record(name, "start");
            if (name === "unavailable") {
                recordAcquisition(name, "UBUNTU_SNAPSHOT_REQUEST status=503 path=/ubuntu/pool/main/l/lsof/lsof_1.deb");
                recordAcquisition(name, "UBUNTU_SNAPSHOT_REQUEST status=200 path=" + secret);
            }
            recordExit(name, code, line + "\n" + secret);
            check();
        }));
    }
} else {
    test("fixture admission", () => {
        console.error(secret);
        if (names.includes("slow")) fixtureImage(1, secret);
        else if (names.includes("observed-base-only-fallback")) verifyFixture(1, secret);
        else provisioningTime(0n);
    });
}
"""


class Diagnostics(unittest.TestCase):
    def test_standalone_env_collects_real_acquisition_spec(self):
        # Preserve the config ancestry without relying on the checkout's client
        # install. A misplaced helper otherwise inherits client/$app settings.
        spec = "env-direct-runner-os-acquisition-5921b0ad.spec.ts"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tests = root / "scripts/tests"
            for path in ("client/tsconfig.json", "scripts/tsconfig.json", "scripts/tests/tsconfig.json",
                         "scripts/tests/package.json", "scripts/tests/vitest.config.ts", f"scripts/tests/{spec}",
                         "scripts/tests/fixtures/direct-runner-os/diagnostics.ts",
                         "scripts/tests/fixtures/direct-runner-os/groups.json"):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / path, root / path)
            (tests / "node_modules").symlink_to(ROOT / "scripts/tests/node_modules")
            # Static listing reads source without transforming imported modules.
            result = subprocess.run(
                ["npx", "--no-install", "vitest", "list", spec, "--no-static-parse", "--json"],
                cwd=tests, text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            cases = json.loads(result.stdout)
            self.assertEqual(len(cases), 31)
            self.assertEqual(len({case["name"] for case in cases}), 31)
            self.assertEqual({Path(case["file"]) for case in cases}, {tests / spec})


    def test_attributed_failure_categories_without_payloads(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tests = root / "scripts/tests"
            tests.mkdir(parents=True)
            (root / "scripts/ci").symlink_to(ROOT / "scripts/ci")
            shutil.copy(ROOT / "scripts/run-env-tests.sh", root / "scripts")
            for name in ("node_modules", "package.json", "vitest.config.ts"):
                (tests / name).symlink_to(ROOT / "scripts/tests" / name)
            shutil.copy(ROOT / "scripts/tests/fixtures/direct-runner-os/diagnostics.ts", tests)
            (tests / "env-direct-runner-os-acquisition-5921b0ad.spec.ts").write_text(SPEC)
            logs = root / "job_logs"
            logs.mkdir()
            (logs / "direct-runner-fixture-build.json").write_text('{"outcome":"success","exitCode":0}')
            result = subprocess.run(["bash", "-c", STEP], cwd=root, env=workflow_env(), timeout=30, text=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertEqual(result.returncode, 1, result.stdout)
            combined = (logs / "direct-runner-os-regression.log").read_text()
            for index, categories in enumerate([
                ["success phase=failed reason=assertion-browser",
                 "observed-lookalike-rejected phase=failed reason=assertion-readiness",
                 "observed-total-failure-no-legacy phase=exit native_exit=80 elapsed_ms=[0-9]+ reason=offline-prerequisite",
                 "observed-partial-fallback phase=exit native_exit=80 elapsed_ms=[0-9]+ reason=unknown-fixture-failure",
                 "missing phase=failed reason=assertion-forbidden",
                 "missing-unusable-browser phase=exit native_exit=80 elapsed_ms=[0-9]+ reason=prepared-browser",
                 "missing-unusable-browser phase=failed reason=assertion-timing",
                 "unavailable phase=ubuntu-lsof-unavailable elapsed_ms=[0-9]+",
                 "unavailable phase=failed reason=scenario-error"],
                ["reason=fixture-missing"],
                ["reason=fixture-incompatible-or-corrupt"],
                ["reason=provisioning-deadline"],
            ], 1):
                log = (logs / f"direct-runner-os-regression-{index}.log").read_text()
                self.assertIn("process_exit=1 outcome=failed", log)
                for category in categories:
                    self.assertRegex(log, category)
                    self.assertRegex(combined, category)
            self.assertIn("aggregate=failed", combined)
            for text in [result.stdout, *(path.read_text() for path in logs.iterdir())]:
                self.assertNotRegex(text, "fixture-user|private-marker|example.invalid|sensitive-detail|AssertionError")
