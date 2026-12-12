"""Forward genuine signed Ubuntu bytes, optionally stalling package bodies."""

import http.server
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

metadata_cache = {}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        if os.environ.get('BLOCK_SECURITY') == '1' and '/dists/resolute-security/' in self.path:
            print('OBSERVED_SECURITY_BLOCKED', flush=True)
            self.send_error(503, 'required security source deliberately unavailable')
            return
        if self.path.endswith('.deb'):
            stall = os.environ.get('STALL_PACKAGES', '1') == '1'
            marker = 'STALL' if stall else 'FORWARD'
            print('OBSERVED_FIRST_MIRROR_PACKAGE_' + marker + ' ' + self.path.rsplit('/', 1)[-1], flush=True)
            try:
                upstream = urllib.request.Request(
                    'https://archive.ubuntu.com' + urllib.parse.unquote(self.path),
                    headers={'User-Agent': 'Debian APT-HTTP/1.3'},
                )
                with urllib.request.urlopen(upstream, timeout=60) as response:
                    self.send_response(response.status)
                    self.send_header('Content-Length', response.headers['Content-Length'])
                    self.end_headers()
                    if stall:
                        # Genuine bytes keep APT active without completing
                        # before the existing 150-second download supervisor.
                        while byte := response.read(1):
                            self.wfile.write(byte)
                            self.wfile.flush()
                            time.sleep(5)
                    else:
                        while chunk := response.read(65536):
                            self.wfile.write(chunk)
                        print('OBSERVED_FIRST_MIRROR_PACKAGE_COMPLETE', flush=True)
            except (BrokenPipeError, ConnectionResetError):
                print('OBSERVED_FIRST_MIRROR_CLIENT_CLOSED', flush=True)
            return
        if self.path in metadata_cache:
            status, body = metadata_cache[self.path]
            self.send_response(status)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        upstream = 'http://security.ubuntu.com' if 'resolute-security' in self.path else 'http://archive.ubuntu.com'
        try:
            response = urllib.request.urlopen(upstream + self.path, timeout=60)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            body = response.read()
            metadata_cache[self.path] = (response.status, body)
            self.send_response(response.status)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)


class AlternativeHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        print('OBSERVED_ALTERNATIVE_BLOCKED ' + self.path, flush=True)
        self.send_error(503, 'alternative deliberately unavailable')


if os.environ.get('BLOCK_ALTERNATIVE') == '1':
    alternative = http.server.ThreadingHTTPServer(('127.0.0.1', 18083), AlternativeHandler)
    alternative.daemon_threads = True
    threading.Thread(target=alternative.serve_forever, daemon=True).start()

server = http.server.ThreadingHTTPServer(('0.0.0.0', 80), Handler)
server.daemon_threads = True
print('OBSERVED_FIRST_MIRROR_LISTENING', flush=True)
server.serve_forever()
