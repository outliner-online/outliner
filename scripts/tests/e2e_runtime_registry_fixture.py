"""Local OCI Distribution HTTP fixture; actual auth/GET/PUT bytes on loopback.

No production method/command replacement. Not proof of GHCR atomicity/access.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import os
import re
from pathlib import Path
import threading
import urllib.parse


def serve(directory):
    directory = Path(directory)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body, digest=False):
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            if digest:
                value = 'sha256:' + hashlib.sha256(body).hexdigest()
                self.send_header('Docker-Content-Digest', 'sha256:' + '0' * 64 if self.server.bad_digest else value)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.startswith('/token?'):
                self.server.scopes.append(urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)['scope'][0])
                if self.headers.get('Authorization') != 'Basic YWN0b3I6dG9rZW4=':
                    return self.reply(401, b'{}')
                return self.reply(200, b'{"token":"local-registry-token"}')
            if self.headers.get('Authorization') != 'Bearer local-registry-token':
                return self.reply(401, b'{}')
            if self.server.fault:
                return self.reply(*self.server.fault)
            reference = urllib.parse.urlsplit(self.path).path.rsplit('/', 1)[-1]
            self.server.reads.append(reference)
            file = directory / reference
            if not file.exists():
                return self.reply(404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}')
            self.reply(200, file.read_bytes(), digest=True)

        def do_PUT(self):
            if self.headers.get('Authorization') != 'Bearer local-registry-token':
                return self.reply(401, b'{}')
            allowed = ('e2e-runtime-good-v1', 'native-ime-runtime-good-v1')
            reference = self.path.removeprefix('/v2/outliner-online/outliner/manifests/')
            if reference not in allowed and not re.fullmatch(r'native-ime-runtime-verified-[1-9][0-9]*-[1-9][0-9]*', reference):
                return self.reply(400, b'{}')
            if reference == self.server.reject_put:
                return self.reply(503, b'{}')
            body = self.rfile.read(int(self.headers['Content-Length']))
            self.server.puts.append(body)
            (directory / ('sha256:' + hashlib.sha256(body).hexdigest())).write_bytes(body)
            pending = directory / 'pending'
            pending.write_bytes(body)
            os.replace(pending, directory / reference)
            self.reply(201, body, digest=True)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.puts = []
    server.scopes = []
    server.reads = []
    server.fault = None
    server.bad_digest = False
    server.reject_put = None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, 'http://127.0.0.1:' + str(server.server_port)
