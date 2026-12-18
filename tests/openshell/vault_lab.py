"""Owner Vault against live OpenShell: add, test, rotate and remove keys through Pirlo's owner API.

Every key here is synthetic. Requests reach the receivers only through OpenShell's credential
injection, and the receivers record whether the real key arrived. Nothing Pirlo stores, logs or
returns may contain a key.
"""
import json
import os
import secrets
import ssl
import subprocess
import threading
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
OWNER = secrets.token_hex(32)
CLIENT = secrets.token_hex(32)
FRONT_TOKEN = secrets.token_hex(32)
READ_TOKEN = secrets.token_hex(32)
PYTHON = "/usr/local/bin/python3.12"
# Same shape as a real key: long, printable, no spaces.
WRONG = "wrong-" + secrets.token_hex(24)
STATUS_KEY = "status-" + secrets.token_hex(24)
for value in (OWNER, CLIENT, FRONT_TOKEN, READ_TOKEN, WRONG, STATUS_KEY):
    print("::add-mask::" + value)


def api(path, payload=None, token=OWNER, expected=200, session=None):
    request = Request("http://127.0.0.1:18767/v1/" + path,
                      data=json.dumps(payload).encode() if payload is not None else None,
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    if session:
        request.add_header("X-Pirlo-Session", session)
    try:
        response = urlopen(request, timeout=90)
    except HTTPError as error:
        response = error
    with response:
        body = response.read()
        allowed = expected if isinstance(expected, tuple) else (expected,)
        assert response.status in allowed, (path, response.status, expected)
        responses.append(body)
        return json.loads(body)


responses = []


class Status(BaseHTTPRequestHandler):
    """The second synthetic service: one ping route and one read route per site."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        server = self.server
        authenticated = self.headers.get("X-Status-Token") == server.key
        with server.lock:
            server.ledger.append((self.path, authenticated))
        status, body = 404, b"{}"
        if not authenticated:
            status = 401
        elif self.path == "/status/v1/ping":
            status, body = 200, b'{"ok":true}'
        elif self.path == "/status/v1/sites/north":
            status, body = 200, b'{"site":"north","state":"green"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_PATCH = do_DELETE = do_GET


def status_server(work, key):
    server = ThreadingHTTPServer(("0.0.0.0", 18769), Status)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(work / "server.pem", work / "server.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.key, server.lock, server.ledger = key, threading.Lock(), []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def start(work, cleanup, service, log):
    env = dict(os.environ, PIRLO_DB=str(work / "vault.db"), PIRLO_OWNER_TOKEN=OWNER, PIRLO_CLIENT_TOKEN=CLIENT,
               PIRLO_SERVICE=str(ROOT / "services" / service / "operations.yaml"),
               PIRLO_FRONT_TOKEN=FRONT_TOKEN, PIRLO_READ_TOKEN=READ_TOKEN)
    output = open(log, "ab")
    cleanup.callback(output.close)
    process = subprocess.Popen(["node", str(ROOT / "controller/server.ts")], env=env, stdout=output, stderr=output)

    def stop():
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
    cleanup.callback(stop)
    for _ in range(240):
        assert process.poll() is None, "Controller exited during startup"
        try:
            api("vault")
            return stop
        except URLError:
            time.sleep(0.25)
    raise TimeoutError("Controller did not become ready")


def providers():
    raw = subprocess.check_output(["openshell", "provider", "list", "--output", "json"], timeout=30)
    return {p["name"]: p for p in json.loads(raw)["providers"]}


def sandboxes():
    raw = subprocess.check_output(["openshell", "sandbox", "list", "--output", "json"], timeout=30)
    return {box["name"] for box in json.loads(raw)["sandboxes"]}


def tested(item_id):
    api(f"vault/{item_id}/test", {})
    for _ in range(240):
        view = api("vault")
        if view["busy"] is None:
            return view["items"][0]["test"]["result"]
        assert view["busy"] == "test", view["busy"]
        time.sleep(0.5)
    raise TimeoutError("Vault test did not finish")


def grant(operation, task, token, session):
    data = dict(task=task, agent=operation, purpose="Synthetic Vault lab", operation=operation, seconds=120)
    g = api("grants", data, token, session=session)
    api(f"grants/{g['id']}/decision", dict(revision=g["revision"], decision="approve"))
    for _ in range(300):
        record = api("grants/" + g["id"], token=token, session=session)
        if record["state"] == "active":
            return record
        assert record["state"] in ("approved", "provisioning"), record
        time.sleep(0.25)
    raise TimeoutError(record)


def wait_closed(g):
    for _ in range(300):
        record = api("grants/" + g["id"])
        if record["state"] == "closed":
            return record
        time.sleep(0.25)
    raise TimeoutError(record)


# Worker-side code: reads the placeholder and lets OpenShell decide whether the real key goes out.
CALL = """
import http.client, os, sys
port, header, variable = int(sys.argv[1]), sys.argv[2], sys.argv[3]
c = http.client.HTTPSConnection("host.openshell.internal", port, timeout=15)
for item in sys.argv[4:]:
    method, path = item.split(" ", 1)
    c.request(method, path, headers={header: os.environ[variable]})
    r = c.getresponse()
    r.read()
    print(method, path, r.status)
"""


def in_sandbox(sandbox, port, header, variable, *calls):
    out = subprocess.check_output(["openshell", "sandbox", "exec", "-n", sandbox, "--no-login-shell", "--",
                                   PYTHON, "-I", "-c", CALL, str(port), header, variable, *calls],
                                  timeout=90, text=True)
    return [int(line.rsplit(" ", 1)[1]) for line in out.strip().splitlines()]


def scan(work, log, *keys):
    """No key in Pirlo's database, its log or any API response."""
    stored = b"".join(p.read_bytes() for p in work.glob("vault.db*"))
    logged = Path(log).read_bytes()
    for key in keys:
        needle = key.encode()
        assert needle not in stored, "key in database"
        assert needle not in logged, "key in controller log"
        assert not any(needle in body for body in responses), "key in an API response"


def run(work, server, key, front):
    """`server` is the Protect mock on 18766 holding `key`."""
    cli = lambda *args: subprocess.run(["openshell", *args], check=True, timeout=120)
    cli("profile", "import", "-f", str(ROOT / "services/protect-mock/profile.yaml"))
    cli("profile", "import", "-f", str(ROOT / "services/status-lab/profile.yaml"))
    log = work / "vault-controller.log"
    session_front, session_read = secrets.token_hex(32), secrets.token_hex(32)
    camera = dict(host="host.openshell.internal", port=18766, fields=dict(camera="demo", preset="1"))
    meta = ("GET", "/proxy/protect/integration/v1/meta/info")

    with ExitStack() as cleanup:
        stop = start(work, cleanup, "protect-lab", log)
        assert api("vault")["items"] == []
        api("grants", dict(task="early", agent="front", purpose="x", operation="front", seconds=60),
            FRONT_TOKEN, 409, session_front)
        api("vault", dict(camera, host="10.0.0.9", key=key), expected=400)
        api("vault", dict(camera, key=key), CLIENT, 403)
        api("vault", dict(camera, key=key), FRONT_TOKEN, 403, session_front)
        assert "camera" not in providers()

        # A wrong key is stored and injected as given: the receiver rejects it.
        item = api("vault", dict(camera, key=WRONG))
        record = providers()["camera"]
        assert record["type"] == "pirlo-protect" and record["credential_keys"] == ["PROTECT_API_KEY"]
        assert tested(item["id"]) == "key_rejected"
        assert server.raw[-1][:3] == (*meta, False), server.raw[-1]
        print("Vault test sent the wrong key through OpenShell and the receiver rejected it")

        item = api(f"vault/{item['id']}/rotate", dict(key=key))
        assert tested(item["id"]) == "ok"
        assert server.raw[-1][:3] == (*meta, True)
        assert not {n for n in sandboxes() if n.startswith("pirlo-")}, "test sandbox left behind"
        print("Rotated to the right key; the test request authenticated through injection")

        # A grant made against the Vault item uses the owner's destination and fields.
        g = grant("front", "door", FRONT_TOKEN, session_front)
        assert g["scope"]["credential"] == dict(item=item["id"], revision=item["revision"])
        api(f"vault/{item['id']}/rotate", dict(key=WRONG), expected=409)
        api(f"vault/{item['id']}/remove", {}, expected=409)
        server.ledger.clear()
        assert in_sandbox(g["sandbox"], 18766, "X-API-Key", "PROTECT_API_KEY",
                          *[f"{m} /proxy/protect/integration/v1/cameras{p}" for m, p in front]) == [204, 200]
        assert server.ledger == [(route, True) for route in front], server.ledger
        api(f"grants/{g['id']}/revoke", {})
        wait_closed(g)
        print("Grant used the Vault key; rotate and remove waited for it to close")

        # A change made outside Pirlo fails closed at the next activation.
        pending = api("grants", dict(task="drift", agent="front", purpose="x", operation="front", seconds=60),
                      FRONT_TOKEN, session=session_front)
        subprocess.run(["openshell", "provider", "update", "camera", "--credential", "PROTECT_API_KEY"],
                       env=dict(os.environ, PROTECT_API_KEY=WRONG), check=True, timeout=60, stdout=subprocess.DEVNULL)
        api(f"grants/{pending['id']}/decision", dict(revision=pending["revision"], decision="approve"))
        assert wait_closed(pending)["reason"] == "credential_changed"
        assert api("vault")["items"][0]["mismatch"] is True
        api("grants", dict(task="blocked", agent="front", purpose="x", operation="front", seconds=60),
            FRONT_TOKEN, 409, session_front)
        item = api(f"vault/{item['id']}/rotate", dict(key=key))
        print("An outside change closed the grant and blocked new ones until the owner rotated")

        # A restart keeps the record and agrees with OpenShell.
        stop()
        stop = start(work, cleanup, "protect-lab", log)
        assert api("vault")["items"][0].get("mismatch") is None
        api(f"vault/{item['id']}/remove", {})
        assert "camera" not in providers()
        api("grants", dict(task="gone", agent="front", purpose="x", operation="front", seconds=60),
            FRONT_TOKEN, 409, session_front)
        stop()
        print("Removal deleted the OpenShell provider and Pirlo refuses new access")

        # The second adapter: one operations file and one profile, no controller change.
        status = status_server(work, STATUS_KEY)
        cleanup.callback(status.shutdown)
        start(work, cleanup, "status-lab", log)
        item = api("vault", dict(host="host.openshell.internal", port=18769, fields=dict(site="north"), key=STATUS_KEY))
        assert tested(item["id"]) == "ok"
        g = grant("read", "site", READ_TOKEN, session_read)
        assert in_sandbox(g["sandbox"], 18769, "X-Status-Token", "STATUS_API_TOKEN",
                          "GET /status/v1/sites/north", "GET /status/v1/sites/south") == [200, 403]
        assert status.ledger == [("/status/v1/ping", True), ("/status/v1/sites/north", True)], status.ledger
        api(f"grants/{g['id']}/revoke", {})
        wait_closed(g)
        api(f"vault/{item['id']}/remove", {})
        assert "status-api" not in providers()
        print("The second adapter added, tested, granted and removed its key the same way")

    scan(work, log, key, WRONG, STATUS_KEY)
    assert not server.key_elsewhere
    print("PASS: Vault keys reached OpenShell only; Pirlo's database, log and responses hold none")
