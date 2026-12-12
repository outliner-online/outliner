"""Serve real signed fallback bytes except for one controlled suite refusal."""

import http.server
import select
import socket
import ssl
import sys
import threading
import urllib.error
import urllib.request


failed_suite = sys.argv[1] if len(sys.argv) == 2 else 'resolute-backports'
if failed_suite not in ('resolute-backports', 'resolute-updates'):
    raise SystemExit('fixture requires an explicit supported failed suite')


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_args):
        pass

    def do_GET(self):
        print('PARTIAL_ALTERNATIVE_REQUEST ' + self.path, flush=True)
        if self.path == '/ubuntu/dists/' + failed_suite + '/InRelease':
            body = (failed_suite + ' deliberately unavailable\n').encode()
            # Keep a complete native 503 response on the persistent TLS stream.
            self.send_response(503, 'Service Unavailable')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            print('PARTIAL_ALTERNATIVE_' + failed_suite.split('-')[1].upper() + '_503', flush=True)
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


class ProxyHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        if self.path != 'archive.ubuntu.com:443':
            self.send_error(403, 'only the configured fallback is controlled')
            return
        with socket.create_connection(('127.0.0.1', 18444), timeout=10) as upstream:
            self.send_response(200, 'Connection established')
            self.end_headers()
            self.close_connection = True
            while True:
                readable, _, _ = select.select((self.connection, upstream), (), (), 60)
                if not readable:
                    return
                for source in readable:
                    data = source.recv(65536)
                    if not data:
                        return
                    destination = upstream if source is self.connection else self.connection
                    destination.sendall(data)


# Only APT's explicit proxy targets this server. Keep public DNS unchanged so
# both forwarding fixtures acquire real signed bytes without proxy-env reliance.
server = http.server.ThreadingHTTPServer(('127.0.0.1', 18444), Handler)
server.daemon_threads = True
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain('/tmp/archive-fixture.crt', '/tmp/archive-fixture.key')
server.socket = context.wrap_socket(server.socket, server_side=True)
proxy = http.server.ThreadingHTTPServer(('127.0.0.1', 18092), ProxyHandler)
proxy.daemon_threads = True
threading.Thread(target=proxy.serve_forever, daemon=True).start()
print('PARTIAL_ALTERNATIVE_LISTENING', flush=True)
server.serve_forever()
