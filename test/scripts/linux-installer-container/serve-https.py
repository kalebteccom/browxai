"""Loopback HTTPS file server for the Linux installer container test.

    python3 -I serve-https.py ROOT CERT KEY LOG

Serves ROOT on 127.0.0.1:443 with the test certificate, and appends one line per
request to LOG as "METHOD PATH STATUS". Inside the container /etc/hosts maps
github.com to 127.0.0.1, so scripts/install.sh downloads from here with no change
to the script. Test code only: it holds no secret and never leaves the container.
"""

import functools
import http.server
import ssl
import sys

root, cert, key, log = sys.argv[1:5]


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        with open(log, "a", encoding="utf-8") as out:
            out.write(f"{self.command} {self.path} {code}\n")

    def log_message(self, format, *args):  # noqa: A002 (the stdlib's name)
        sys.stderr.write("serve-https: " + (format % args) + "\n")


server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 443), functools.partial(Handler, directory=root)
)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.minimum_version = ssl.TLSVersion.TLSv1_2
context.load_cert_chain(cert, key)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
