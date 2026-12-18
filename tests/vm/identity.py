"""Control-side substitute for Serve in the disposable lab. No live tailnet."""
import http.client
import json
import os
import socket
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

ORIGIN = os.environ["PIRLO_OWNER_ORIGIN"]
HOST = urlsplit(ORIGIN).netloc
LOGIN = os.environ["PIRLO_OWNER_LOGIN"]
SOCKET = os.environ["PIRLO_OWNER_SOCKET"]
FORWARDED = {"Host": "localhost", "X-Forwarded-Host": HOST, "X-Forwarded-Proto": "https"}


class OwnerConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(5)
        self.sock.connect(SOCKET)


def owner_api(path, payload, expected):
    connection = OwnerConnection(HOST)
    try:
        headers = {**FORWARDED, "Tailscale-User-Login": LOGIN, "X-Pirlo-Console": "1",
                   "Content-Type": "application/json", "Origin": ORIGIN}
        connection.request("POST" if payload is not None else "GET", "/v1/" + path,
                           json.dumps(payload) if payload is not None else None, headers)
        response = connection.getresponse()
        allowed = expected if isinstance(expected, tuple) else (expected,)
        assert response.status in allowed, (path, response.status)
        return json.load(response)
    finally:
        connection.close()


class Proxy(BaseHTTPRequestHandler):
    def forward(self):
        # The fixture derives the user from a verified client certificate. Never
        # forward browser-provided identity or arbitrary proxy headers.
        cert = self.connection.getpeercert()
        login = dict(item for group in cert["subject"] for item in group)["commonName"] if cert else None
        headers = {k: self.headers[k] for k in ("Host", "Sec-Fetch-Site", "Origin", "Content-Type",
                   "X-Pirlo-Console", "Authorization") if self.headers[k] is not None}
        headers.update(FORWARDED)
        headers["X-Forwarded-Host"] = self.headers.get("Host", "")
        if login:
            headers["Tailscale-User-Login"] = login
        connection = OwnerConnection(HOST)
        try:
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            connection.request(self.command, self.path, body, headers)
            response = connection.getresponse()
            data = response.read()
            self.send_response(response.status)
            for k, v in response.getheaders():
                if k.lower() not in ("connection", "transfer-encoding", "content-length", "keep-alive"):
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        finally:
            connection.close()

    do_GET = do_POST = forward

    def log_message(self, *args):
        pass


def start_proxy(work, cleanup):
    assert os.stat(SOCKET).st_mode & 0o077 == 0
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(work / "server.pem", work / "server.key")
    context.load_verify_locations(work / "ca.pem")
    context.verify_mode = ssl.CERT_OPTIONAL
    proxy = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 18768), Proxy))
    proxy.socket = context.wrap_socket(proxy.socket, server_side=True)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    cleanup.callback(proxy.shutdown)
    for bad in ({"Tailscale-User-Login": "other@example.test"}, {"Origin": "https://other.example"},
                {"Host": "other.example"}, {"Sec-Fetch-Site": "cross-site"}, {"X-Pirlo-Console": ""}):
        connection = OwnerConnection(HOST)
        headers = {**FORWARDED, "Tailscale-User-Login": LOGIN, "X-Pirlo-Console": "1", "Origin": ORIGIN, **bad}
        connection.request("GET", "/v1/console", headers=headers)
        assert connection.getresponse().status == 403
        connection.close()
    connection = http.client.HTTPSConnection(HOST, context=ssl.create_default_context(cafile=work / "ca.pem"))
    connection.request("GET", "/console/", headers={"Tailscale-User-Login": LOGIN})
    assert connection.getresponse().status == 403
    connection.close()
    print("PASS: no identity, forged identity, wrong owner, foreign host and cross-origin reads refused")
