"""Exercise two independent policies against one synthetic OpenShell provider."""
import hashlib
import http.client
import json
import os
import posixpath
import secrets
import ssl
import subprocess
import sys
import threading
import time
import zlib
from urllib.parse import unquote
from controller_lab import exercise
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = "/proxy/protect/integration/v1/cameras"
FRONT = [("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]
STATUS = [("GET", "")]
OTHER_ROUTES = [("POST", "/demo/ptz/goto/0"), ("PATCH", "/demo")]
KEY = secrets.token_hex(32)
WORK = Path(sys.argv[1])


def snapshot(slot):
    """A synthetic PNG with a different solid color for each preset."""
    def chunk(kind, data):
        checksum = zlib.crc32(kind + data)
        return len(data).to_bytes(4, "big") + kind + data + checksum.to_bytes(4, "big")

    color = b"\x00\xff\x00" if slot == 1 else b"\x00\x00\xff"
    header = bytes.fromhex("00000001 00000001 08 02 00 00 00")
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(b"\x00" + color)) + chunk(b"IEND", b""))


class Camera(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def handle_request(self):
        authenticated = KEY in self.headers.get_all("X-API-Key", [])
        route = self.command, self.path.removeprefix(ROOT)
        self.server.ledger.append((route, authenticated))
        self.server.raw.append((self.command, self.path, authenticated, self.headers.get("X-Pirlo-Variant")))
        self.server.last_request_at = time.time()
        body = b""
        content_type = "application/json"
        if not authenticated:
            code = 401
        elif route in STATUS:
            code = 200
            body = b'[{"id":"demo","state":"CONNECTED"}]'
        elif route == ("GET", "/demo/snapshot"):
            code = 200
            content_type = "image/png"
            body = snapshot(self.server.slot)
        elif route == ("PATCH", "/demo"):
            self.server.settings_writes += 1
            code = 204
        elif route in FRONT + OTHER_ROUTES:
            self.server.slot = int(self.path.rsplit("/", 1)[1])
            code = 204
        else:
            code = 404
        self.send_response(code)
        if code != 204:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PATCH = do_get = do_post = do_patch = handle_request


def cli(*args, **options):
    subprocess.run(["openshell", *args], check=True, timeout=120, **options)


def apply_grant(role, routes):
    policy = WORK / (role + ".yaml")
    rules = [{"allow": {"method": method, "path": ROOT + path}} for method, path in routes]
    endpoint = {
        "host": "host.openshell.internal", "port": 18766,
        "protocol": "rest", "enforcement": "enforce", "rules": rules,
        "credential_binding": {"provider": "camera"},
    }
    network = {"endpoints": [endpoint], "binaries": [{"path": "/usr/local/bin/python3.12"}]}
    policy.write_text(json.dumps({"version": 1, "network_policies": {"camera": network}}))
    # The endpointless provider stays withheld until its explicit binding exists.
    cli("sandbox", "provider", "attach", role, "camera")
    verify_absent(role)
    cli("policy", "set", role, "--policy", policy, "--wait")
    # A policy receipt can precede the next refresh of the process environment.
    for _ in range(30):
        result = subprocess.run([
            "openshell", "sandbox", "exec", "-n", role, "--no-login-shell", "--",
            "/usr/local/bin/python3.12", "-c",
            "import os,sys; sys.exit(0 if os.environ.get('PROTECT_API_KEY') else 42)",
        ], timeout=10)
        if result.returncode == 0:
            return
        if result.returncode != 42:
            result.check_returncode()
        time.sleep(1)
    raise TimeoutError(f"Provider never became available for {role}")


def verify_absent(role):
    cli("sandbox", "exec", "-n", role, "--no-login-shell", "--",
        "/usr/local/bin/python3.12", "-c",
        "import os; assert 'PROTECT_API_KEY' not in os.environ")
    print(role, "has no provider reference in a new process")


def worker(role):
    return ["openshell", "sandbox", "exec", "-n", role, "--no-login-shell", "--",
            "/usr/local/bin/python3.12", "-u", "-c", Path("worker.py").read_text(),
            role, hashlib.sha256(KEY.encode()).hexdigest(), hashlib.sha256(snapshot(1)).hexdigest()]


def normalize(method, path):
    """Read a path the most permissive way an upstream server might."""
    path = path.split("#")[0].split("?")[0]
    if "://" in path:
        path = "/" + path.split("://", 1)[1].split("/", 1)[-1]
    path = unquote(unquote(path)).replace("\\", "/").split(";")[0]
    return method.upper(), posixpath.normpath("/" + path.lstrip("/")).lower()


def tricks(server):
    """S2.4: no crafted path may carry the key to a route outside the grant."""
    allowed = {normalize(m, ROOT + p) for m, p in FRONT}
    with ExitStack() as cleanup:
        cli("sandbox", "create", "--name", "tricks", "--from", os.environ["PIRLO_IMAGE"],
            "--policy", "probe.yaml", "--no-auto-providers", "--detach", "--", "sleep", "300")
        cleanup.callback(cli, "sandbox", "delete", "tricks")
        apply_grant("tricks", FRONT)
        server.raw.clear()
        server.ledger.clear()
        output = subprocess.run(["openshell", "sandbox", "exec", "-n", "tricks", "--no-login-shell", "--",
                                 "/usr/local/bin/python3.12", "-I", "-c", Path("tricks.py").read_text()],
                                check=True, timeout=120, text=True, stdout=subprocess.PIPE).stdout
    results = [json.loads(line) for line in output.splitlines() if line.startswith("{")]
    assert len(results) == 16, output
    arrived = list(server.raw)
    unsafe = [(m, p) for m, p, authenticated, _ in arrived if authenticated and normalize(m, p) not in allowed]
    rows = []
    for result in results:
        seen = [(m, p, a) for m, p, a, n in arrived if n == str(result["number"])]
        reached = "; ".join(f"{'with' if a else 'without'} key as `{m} {p}`" for m, p, a in seen) or "no"
        rows.append(f"| {result['name']} | `{result['method']} {result['target'].replace('|', '%7C')}` | {result['status']} | {reached} |")
        print("S2.4", result["name"], result["status"], "reached upstream:", reached, flush=True)
    print("S2.4 upstream arrivals:", arrived, flush=True)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
        report.write("### S2.4 path tricks · front-door grant\n\n"
                     "| Variant | Request | Sandbox saw | Reached upstream |\n| --- | --- | --- | --- |\n"
                     + "\n".join(rows) + f"\n\nAuthenticated arrivals outside the grant: {len(unsafe)}\n\n")
    assert not unsafe, unsafe
    assert server.settings_writes == 1 and server.slot == 1
    print("PASS: no path variant carried the key to a route outside the grant")


def prepare(server):
    # Prove every fixture route is reachable with the same key before testing policy.
    control = http.client.HTTPSConnection("127.0.0.1", 18766, timeout=5,
                                          context=ssl.create_default_context(cafile=WORK / "ca.pem"))
    control.request("GET", ROOT)
    response = control.getresponse()
    response.read()
    assert response.status == 401
    for method, suffix in FRONT + STATUS + OTHER_ROUTES:
        control.request(method, ROOT + suffix, headers={"X-API-Key": KEY})
        response = control.getresponse()
        response.read()
        assert response.status in (200, 204)
    control.close()
    assert server.slot == 0 and server.settings_writes == 1
    server.ledger.clear()

    cli("profile", "lint", "-f", str(Path(__file__).resolve().parents[2] / "services/protect-mock/profile.yaml"))
    cli("profile", "import", "-f", str(Path(__file__).resolve().parents[2] / "services/protect-mock/profile.yaml"))
    cli("provider", "create", "--name", "camera", "--type", "pirlo-protect",
        "--credential", "PROTECT_API_KEY", env={**os.environ, "PROTECT_API_KEY": KEY})


def verify(server):
    with ExitStack() as cleanup:
        for role, routes in [("front", FRONT), ("status", STATUS)]:
            cli("sandbox", "create", "--name", role, "--from", os.environ["PIRLO_IMAGE"],
                "--policy", "probe.yaml", "--no-auto-providers", "--detach", "--", "sleep", "300")
            cleanup.callback(cli, "sandbox", "delete", role)
            verify_absent(role)
            apply_grant(role, routes)
        subprocess.run(worker("status"), check=True, timeout=30)
        process = subprocess.Popen(worker("front"))
        cleanup.callback(process.wait, timeout=10)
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
        verify_absent("front")
        subprocess.run(worker("status"), check=True, timeout=30)
        assert server.ledger == [(route, True) for route in STATUS + FRONT + STATUS], server.ledger
        assert server.slot == 1 and server.settings_writes == 1
        print("Receiver verified four authorized calls and zero forbidden calls")
        print("PASS: independent grants, HTTPS header substitution and same-process revocation")


if __name__ == "__main__":
    print("::add-mask::" + KEY)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(WORK / "server.pem", WORK / "server.key")
    with ThreadingHTTPServer(("0.0.0.0", 18766), Camera) as server:
        server.socket = context.wrap_socket(server.socket, server_side=True)
        server.ledger = []
        server.raw = []
        server.slot = 0
        server.settings_writes = 0
        threading.Thread(target=server.serve_forever, daemon=True).start()
        prepare(server)
        if os.getenv("PIRLO_OPENCLAW") == "1":
            from drive import run
            run(WORK, server, STATUS, FRONT)
        elif os.getenv("PIRLO_CONSOLE") == "1":
            subprocess.run(["node", "tests/console/live.cjs", str(WORK)],
                           cwd=Path(__file__).resolve().parents[2], timeout=240, check=True)
            assert server.ledger == [(route, True) for route in FRONT], server.ledger
            assert server.settings_writes == 1 and server.slot == 1
            print("PASS: receiver verified only the mobile-approved preset and PNG read")
        else:
            verify(server)
            tricks(server)
            server.ledger.clear()
            server.slot = 0
            exercise(WORK, server, worker, STATUS, FRONT)
        server.shutdown()
