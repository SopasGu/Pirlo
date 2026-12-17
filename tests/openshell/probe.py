"""Run against a new OpenShell gateway on a disposable CI runner."""
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.request import urlopen


class Receiver(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.requests.append(self.path)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"fixture")


def main():
    with HTTPServer(("0.0.0.0", 18765), Receiver) as server:
        server.requests = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for path in ["/allowed", "/blocked"]:
            with urlopen("http://127.0.0.1:18765" + path, timeout=5) as response:
                assert response.read() == b"fixture"
        server.requests.clear()
        subprocess.run([
            "openshell", "sandbox", "create", "--name", "pirlo-check",
            "--no-keep", "--no-auto-providers", "--from", os.environ["PIRLO_IMAGE"],
            "--policy", "probe.yaml", "--", "/usr/local/bin/python3.12", "-c",
            """
from urllib.request import urlopen
from urllib.error import HTTPError
base = 'http://host.openshell.internal:18765'
with urlopen(base + '/allowed', timeout=10) as response:
    assert response.read() == b'fixture'
print('Allowed route succeeded')
try:
    urlopen(base + '/blocked', timeout=10)
except HTTPError as error:
    assert error.code == 403, error.code
    print('Blocked route returned HTTP 403')
else:
    raise RuntimeError('Forbidden route succeeded')
""",
        ], check=True, timeout=240)
        assert server.requests == ["/allowed"], server.requests
        print("PASS: receiver saw only the permitted sandbox request")
        server.shutdown()


if __name__ == "__main__":
    main()
