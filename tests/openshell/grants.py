"""Exercise two independent policies against one synthetic OpenShell provider."""
import hashlib
import http.client
import json
import os
import secrets
import ssl
import subprocess
import sys
import threading
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = "/proxy/protect/integration/v1/cameras"
FRONT = [("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]
STATUS = [("GET", "")]
KEY = secrets.token_hex(32)
WORK = Path(sys.argv[1])


class Camera(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle_request(self):
        authenticated = self.headers.get("X-API-Key") == KEY
        route = self.command, self.path.removeprefix(ROOT)
        self.server.ledger.append((route, authenticated))
        if not authenticated:
            code = 401
        elif route in FRONT + STATUS + [("POST", "/demo/ptz/goto/0"), ("PATCH", "/demo")]:
            code = 204 if self.command == "POST" else 200
        else:
            code = 404
        self.send_response(code)
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_GET = do_POST = do_PATCH = handle_request


def cli(*args, **options):
    subprocess.run(["openshell", *args], check=True, timeout=120, **options)


def create_worker(role, routes):
    policy = WORK / (role + ".yaml")
    rules = [{"allow": {"method": method, "path": ROOT + path}} for method, path in routes]
    endpoint = {
        "host": "host.openshell.internal", "port": 18766,
        "protocol": "rest", "enforcement": "enforce", "rules": rules,
        "credential_binding": {"provider": "camera"},
    }
    network = {"endpoints": [endpoint], "binaries": [{"path": "/usr/local/bin/python3.12"}]}
    policy.write_text(json.dumps({"version": 1, "network_policies": {"camera": network}}))
    cli("sandbox", "create", "--name", role, "--from", os.environ["PIRLO_IMAGE"],
        "--policy", policy, "--no-auto-providers", "--provider", "camera",
        "--detach", "--", "sleep", "300")


def worker(role):
    return ["openshell", "sandbox", "exec", "-n", role, "--no-login-shell", "--",
            "/usr/local/bin/python3.12", "-u", "-c", Path("worker.py").read_text(),
            role, hashlib.sha256(KEY.encode()).hexdigest()]


def verify(server):
    # Prove every fixture route is reachable with the same key before testing policy.
    control = http.client.HTTPSConnection("127.0.0.1", 18766, timeout=5,
                                          context=ssl.create_default_context(cafile=WORK / "ca.pem"))
    for method, suffix in FRONT + STATUS + [("POST", "/demo/ptz/goto/0"), ("PATCH", "/demo")]:
        control.request(method, ROOT + suffix, headers={"X-API-Key": KEY})
        response = control.getresponse()
        response.read()
        assert response.status in (200, 204)
    control.close()
    server.ledger.clear()

    cli("profile", "import", "-f", "protect.yaml")
    cli("provider", "create", "--name", "camera", "--type", "pirlo-protect",
        "--credential", "PROTECT_API_KEY", env={**os.environ, "PROTECT_API_KEY": KEY})
    with ExitStack() as cleanup:
        for role, routes in [("front", FRONT), ("status", STATUS)]:
            create_worker(role, routes)
            cleanup.callback(cli, "sandbox", "delete", role)
        subprocess.run(worker("status"), check=True, timeout=30)
        process = subprocess.Popen(worker("front"))
        cleanup.callback(process.kill)
        deadline = time.monotonic() + 30
        while len(server.ledger) < 3:
            if process.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("Front worker failed before revocation")
            time.sleep(0.1)
        assert server.ledger == [(route, True) for route in STATUS + FRONT], server.ledger
        start = time.monotonic()
        # An endpointless provider cannot be detached while the policy refers to it.
        # Keep the allowed paths intact so route denial cannot mask a stale key.
        policy = WORK / "front.yaml"
        unbound = json.loads(policy.read_text())
        del unbound["network_policies"]["camera"]["endpoints"][0]["credential_binding"]
        policy.write_text(json.dumps(unbound))
        cli("policy", "set", "front", "--policy", policy, "--wait")
        cli("sandbox", "provider", "detach", "front", "camera", "--wait", "--timeout", "30")
        print(f"Detach acknowledged after {time.monotonic() - start:.2f}s")
        cli("sandbox", "exec", "-n", "front", "--", "touch", "/tmp/retry")
        assert process.wait(timeout=30) == 0
        subprocess.run(worker("status"), check=True, timeout=30)
        assert server.ledger == [(route, True) for route in STATUS + FRONT + STATUS], server.ledger
        print("PASS: independent grants, HTTPS header substitution and same-process revocation")


if __name__ == "__main__":
    print("::add-mask::" + KEY)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(WORK / "server.pem", WORK / "server.key")
    with ThreadingHTTPServer(("0.0.0.0", 18766), Camera) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        server.ledger = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        verify(server)
        server.shutdown()
