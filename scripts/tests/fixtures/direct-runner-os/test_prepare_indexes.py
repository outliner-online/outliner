"""Run with python3 test_prepare_indexes.py on Linux with Python 3.11+, APT 3 and GnuPG."""

import gzip
import lzma
import os
import shlex
import subprocess
import tempfile
import threading
import unittest
from email.utils import formatdate
from hashlib import sha256
from http.server import HTTPServer, SimpleHTTPRequestHandler
from pathlib import Path


class PreparedIndexes(unittest.TestCase):
    def test_publisher_gzip(self):
        script = Path(__file__).with_name("prepare-inputs.sh").read_text()
        update = next(line for line in script.replace("\\\n", "").splitlines()
                  if line.startswith("apt-get ") and line.endswith(" update"))
        fixture = shlex.split(update)
        usual = fixture.copy()
        option = usual.index("Acquire::IndexTargets::deb::Packages::CompressionTypes=gz")
        self.assertEqual(usual[option - 1], "-o")
        del usual[option - 1:option + 1]

        tmp = self.enterContext(tempfile.TemporaryDirectory())
        root = Path(tmp)
        dist = root / "repo/dists/test"
        target = dist / "main/binary-amd64"
        target.mkdir(parents=True)
        raw = b"Package: example\nVersion: 1\nArchitecture: amd64\nDescription: sample\n\n"
        # A distinctive gzip header makes recompression observable even for tiny inputs.
        publisher = gzip.compress(raw, mtime=123456789)
        release = ("Suite: test\nCodename: test\nComponents: main\nArchitectures: amd64\n"
                   f"Date: {formatdate(usegmt=True)}\nSHA256:\n")
        for suffix, data in [("", raw), (".xz", lzma.compress(raw)), (".gz", publisher)]:
            index = target / ("Packages" + suffix)
            index.write_bytes(data)
            release += f" {sha256(data).hexdigest()} {len(data)} {index.relative_to(dist)}\n"

        gpg = ["gpg", "--homedir", tmp, "--batch", "--pinentry-mode", "loopback", "--passphrase", ""]
        subprocess.run([*gpg, "--quick-gen-key", "Fixture <apt@example.invalid>", "rsa2048", "sign", "1d"],
                       check=True)
        key = root / "fixture.gpg"
        key.write_bytes(subprocess.check_output([*gpg, "--export"]))
        subprocess.run([*gpg, "--output", dist / "InRelease", "--clearsign"],
                       input=release.encode(), check=True)

        requests = []

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *args):
                super().__init__(*args, directory=root / "repo")

            def do_GET(self):
                requests.append(self.path)
                super().do_GET()

        server = HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}"
        (root / "sources.list").write_text(f"deb [arch=amd64 signed-by={key}] {url} test main\n")
        (root / "status").touch()
        config = root / "apt.conf"
        config.write_text(f'Dir::Etc "{root}"; Dir::Etc::parts "-"; Dir::Etc::main "-";\n'
                          f'Dir::State "{root}"; Dir::State::status "{root}/status"; Dir::Cache "{root}";\n'
                          'APT::Architecture "amd64"; Acquire::http::Proxy "DIRECT";\n'
                          'Acquire::CompressionTypes::Order { "xz"; "gz"; };\n')

        def acquire(command, suffix):
            lists = root / suffix
            (lists / "partial").mkdir(parents=True)
            requests.clear()
            subprocess.run([*command[:-1], "-o", f"Dir::State::lists={lists}", "update"],
                           env=dict(os.environ, APT_CONFIG=str(config)), check=True, timeout=20)
            self.assertEqual([p for p in requests if "/Packages" in p],
                             ["/dists/test/main/binary-amd64/Packages." + suffix])
            saved, = lists.glob("*_main_binary-amd64_Packages.gz")
            return saved.read_bytes()

        converted = acquire(usual, "xz")
        self.assertEqual(gzip.decompress(converted), raw)
        self.assertNotEqual(sha256(converted).digest(), sha256(publisher).digest())
        self.assertEqual(acquire(fixture, "gz"), publisher)


if __name__ == "__main__":
    unittest.main()
