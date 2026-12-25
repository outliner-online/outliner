"""Exercise the offline Java gate in the built Schedule Hosting image."""
import os
import subprocess
import unittest


class ScheduleHostingJavaImage(unittest.TestCase):
    def run_image_gate(self, *docker_options):
        return subprocess.run([
            "docker", "run", "--rm", "--pull=never", "--network=none",
            "--env", "RUNNER_TOOL_CACHE=/empty-java-tool-cache",
            "--tmpfs", "/empty-java-tool-cache",
            *docker_options, "--entrypoint", "bash",
            os.environ["SCHEDULE_HOSTING_TEST_IMAGE"], "/usr/local/bin/verify-schedule-hosting-java",
        ], capture_output=True, text=True, timeout=60)

    def test_image_owned_java_passes_offline_with_an_empty_tool_cache(self):
        result = self.run_image_gate()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Verified Schedule Hosting Java", result.stdout)

    def test_missing_image_java_fails_without_falling_back(self):
        result = self.run_image_gate("--tmpfs", "/opt/java/openjdk")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("requires the image-owned Java on PATH", result.stderr)

    def test_unusable_image_java_fails_when_the_jvm_cannot_start(self):
        result = self.run_image_gate("--env", "JAVA_TOOL_OPTIONS=-XX:NotARealJvmOption")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("Unrecognized VM option", result.stderr)
