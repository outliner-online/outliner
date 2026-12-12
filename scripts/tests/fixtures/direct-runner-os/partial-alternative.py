"""Serve the real signed fallback except for an optional backports pocket."""

import http.server
import ssl
import urllib.error
import urllib.request


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        print('PARTIAL_ALTERNATIVE_REQUEST ' + self.path, flush=True)
        if self.path == '/ubuntu/dists/resolute-backports/InRelease':
            self.send_error(503, 'optional backports deliberately unavailable')
            print('PARTIAL_ALTERNATIVE_BACKPORTS_503', flush=True)
            return
        request = urllib.request.Request(
            'https://archive.ubuntu.com' + self.path,
            headers={'User-Agent': 'Debian APT-HTTP/1.3'},
        )
        try:
            response = urllib.request.urlopen(request, timeout=60)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            body = response.read()
            self.send_response(response.status)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)


server = http.server.ThreadingHTTPServer(('0.0.0.0', 443), Handler)
server.daemon_threads = True
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain('/tmp/archive-fixture.crt', '/tmp/archive-fixture.key')
server.socket = context.wrap_socket(server.socket, server_side=True)
print('PARTIAL_ALTERNATIVE_LISTENING', flush=True)
server.serve_forever()
