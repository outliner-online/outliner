"""Exercise the exact offline version check copied into the Native IME image."""
import subprocess
import unittest

from test_daily_e2e_runtime import ROOT


class ChromeVersionCheck(unittest.TestCase):
    version = '150.0.7339.15'
    chrome = 'Google Chrome for Testing ' + version
    driver = 'ChromeDriver ' + version

    def verify(self, browser, driver):
        return subprocess.run(['bash', str(ROOT / 'scripts/native-ime-regression/ubuntu/verify-chrome-versions.sh'),
                               self.version, browser, driver], capture_output=True, text=True)

    def test_whitespace_and_build_metadata_preserve_exact_release(self):
        for browser, driver in ((self.chrome + ' ', self.driver),
                                (self.chrome, self.driver + ' (build-id) ')):
            result = self.verify(browser, driver)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'expected={self.version} chrome={self.version} chromedriver={self.version}', result.stdout)

    def test_different_patch_and_partial_tokens_fail(self):
        for browser, driver in (
            (self.chrome + '1', self.driver),
            (self.chrome, self.driver + '1'),
            (self.chrome + '-beta', self.driver),
            (self.chrome, self.driver + '.0'),
            (self.chrome.replace(self.version, '150.0.7339.14'), self.driver),
            ('diagnostic ' + self.chrome, self.driver),
            (self.chrome, 'diagnostic ' + self.driver),
        ):
            with self.subTest(browser=browser, driver=driver):
                result = self.verify(browser, driver)
                self.assertEqual(result.returncode, 1)
                self.assertIn(self.version, result.stdout + result.stderr)
