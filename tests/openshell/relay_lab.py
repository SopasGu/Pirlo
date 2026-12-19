"""Pinned relay against live OpenShell: a UniFi-style console with a home-made certificate.

The stand-in console listens on a private address (a dummy interface) with a self-signed certificate
that names unifi.local and localhost but not its address, as UniFi consoles ship. OpenShell refuses it
directly. Through Pirlo's relay, pinned to the certificate the owner confirmed, the key reaches it: for
the pick lists, the key check and a paired agent's grant. A different certificate is refused before
any byte reaches the device, and the item stays blocked until the owner trusts the new one.
Every key is synthetic. Nothing Pirlo stores, logs or returns may contain one.
"""
import hashlib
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
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
OWNER, CLIENT = secrets.token_hex(32), secrets.token_hex(32)
KEY = "unifi-" + secrets.token_hex(24)
LAN = "10.213.7.2"
CAMERAS = [{"id": secrets.token_hex(12), "name": "Front Door"}, {"id": secrets.token_hex(12), "name": "Garage"}]
SITES = [{"id": "6f1c8e2a-5d4b-4f6e-9a8b-1c2d3e4f5a6b", "name": "Default", "internalReference": "default"}]
DEVICES = [{"id": "2c4e6a8b-1d3f-4a5b-9c7d-8e0f1a2b3c4d", "name": "Office switch"}]
RELAY_PORTS = (18800, 18809)
for value in (OWNER, CLIENT, KEY):
    print("::add-mask::" + value)
responses = []


def call(path, payload=None, token=OWNER, expected=200, headers=None):
    request = Request("http://127.0.0.1:18767/v1/" + path, data=json.dumps(payload).encode() if payload is not None else None,
                      headers={"Content-Type": "application/json", **({"Authorization": "Bearer " + token} if token else {}),
                               **(headers or {})})
    try:
        response = urlopen(request, timeout=90)
    except HTTPError as error:
        response = error
    with response:
        body = response.read()
        allowed = expected if isinstance(expected, tuple) else (expected,)
        assert response.status in allowed, (path, response.status, expected, body[:200])
        responses.append(body)
        return json.loads(body)


class Console(BaseHTTPRequestHandler):
    """The parts of the UniFi Network and Protect integration APIs the onboarding reads."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        ok = self.headers.get("X-API-Key") == KEY
        with self.server.lock:
            self.server.ledger.append((self.path, ok))
        routes = {
            "/proxy/protect/integration/v1/meta/info": {"applicationVersion": "7.4.114"},
            "/proxy/protect/integration/v1/cameras": CAMERAS,
            "/proxy/network/integration/v1/info": {"applicationVersion": "10.6.102"},
            "/proxy/network/integration/v1/sites": {"offset": 0, "limit": 25, "count": 1, "totalCount": 1, "data": SITES},
            f"/proxy/network/integration/v1/sites/{SITES[0]['id']}/devices": {"offset": 0, "count": 1, "data": DEVICES},
        }
        status, body = (401, {}) if not ok else (200, routes[self.path]) if self.path in routes else (404, {})
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def console(work, name):
    """A self-signed certificate like a UniFi console's: no IP address in it."""
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2",
                    "-subj", "/CN=unifi.local", "-addext", "subjectAltName=DNS:unifi.local,DNS:localhost",
                    "-keyout", work / (name + ".key"), "-out", work / (name + ".pem")], check=True, stderr=subprocess.DEVNULL)
    der = ssl.PEM_cert_to_DER_cert((work / (name + ".pem")).read_text())
    return hashlib.sha256(der).hexdigest()


def serve(work, name):
    server = ThreadingHTTPServer((LAN, 443), Console)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(work / (name + ".pem"), work / (name + ".key"))
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.lock, server.ledger = threading.Lock(), []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def start(work, cleanup, log):
    env = dict(os.environ, PIRLO_DB=str(work / "relay.db"), PIRLO_OWNER_TOKEN=OWNER, PIRLO_CLIENT_TOKEN=CLIENT, PIRLO_PAIRED="1",
               PIRLO_SERVICES=",".join(str(ROOT / "services" / s / "operations.yaml") for s in ("protect", "network")),
               # With host networking (a gateway on 127.0.0.1) OpenShell's proxy maps
               # host.openshell.internal to 127.0.0.1, so the relay listens only there.
               PIRLO_RELAY_LISTEN="127.0.0.1", PIRLO_RELAY_PORTS="%d-%d" % RELAY_PORTS,
               PIRLO_RELAY_CERT=str(work / "relay/relay.pem"), PIRLO_RELAY_KEY=str(work / "relay/relay.key"))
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
            call("vault")
            return stop
        except URLError:
            time.sleep(0.25)
    raise TimeoutError("Controller did not become ready")


def item(item_id):
    return next(i for i in call("vault")["items"] if i["id"] == item_id)


def idle(item_id):
    for _ in range(480):
        current = item(item_id)
        if current["busy"] is None:
            return current
        time.sleep(0.5)
    raise TimeoutError(item_id)


def picked(item_id, field):
    call(f"vault/{item_id}/choices", dict(field=field))
    return idle(item_id)["picked"]


def tested(item_id):
    call(f"vault/{item_id}/test", {})
    return idle(item_id)["test"]["result"]


def run(work):
    cli = lambda *args: subprocess.run(["openshell", *args], check=True, timeout=120)
    for service in ("protect", "network"):
        cli("profile", "import", "-f", str(ROOT / "services" / service / "profile.yaml"))
    for command in (["ip", "link", "add", "pirlo1", "type", "dummy"], ["ip", "addr", "add", LAN + "/32", "dev", "pirlo1"],
                    ["ip", "link", "set", "pirlo1", "up"], ["sysctl", "-qw", "net.ipv4.ip_unprivileged_port_start=443"]):
        subprocess.run(["sudo", *command], check=True, timeout=30)
    pin = console(work, "unifi")
    other = console(work, "replaced")
    log = work / "relay-controller.log"

    with ExitStack() as cleanup:
        device = serve(work, "unifi")
        cleanup.callback(device.shutdown)
        start(work, cleanup, log)

        # The owner reads the certificate: one handshake, nothing sent.
        cert = call("vault/inspect", dict(host=LAN, port=443))
        assert cert["sha256"] == pin and cert["verified"] is False and cert["selfSigned"] is True, cert
        assert cert["names"] == ["unifi.local", "localhost"], cert
        assert device.ledger == []
        call("vault/inspect", dict(host="8.8.8.8", port=443), expected=400)
        print("Certificate read without a request: self-signed, no IP address, as UniFi ships it")

        # Without a pin, OpenShell refuses the console's certificate: the key never leaves.
        direct = call("vault", dict(service="camera", host=LAN, port=443, key=KEY))
        result = tested(direct["id"])
        print("Direct check result:", result)
        assert result != "ok" and device.ledger == [], (result, device.ledger)
        call(f"vault/{direct['id']}/remove", {})
        print("Direct: OpenShell refused the self-signed certificate and sent nothing")

        # Pinned: the key check, then the camera list agents pick from, both read through the relay.
        camera = call("vault", dict(service="camera", host=LAN, port=443, key=KEY, pin=pin))
        assert camera["relay"] == RELAY_PORTS[0] and camera["pin"] == pin
        assert tested(camera["id"]) == "ok"
        assert device.ledger == [("/proxy/protect/integration/v1/meta/info", True),
                                 ("/proxy/protect/integration/v1/cameras", True)], device.ledger
        listed = item(camera["id"])["lists"]["camera"]["options"]
        assert listed == [{"id": c["id"], "label": c["name"]} for c in CAMERAS], listed
        print("Pinned: OpenShell injected the key through the relay; the key check and camera list reached the console")

        network = call("vault", dict(service="network", host=LAN, port=443, key=KEY, pin=pin))
        assert network["relay"] == RELAY_PORTS[0] + 1
        sites = picked(network["id"], "site")
        assert sites["options"] == [{"id": SITES[0]["id"], "label": "Default"}], sites
        call(f"vault/{network['id']}/fields", dict(fields=dict(site=SITES[0]["id"])))
        assert tested(network["id"]) == "ok"
        assert item(network["id"])["lists"]["device"]["options"] == [{"id": DEVICES[0]["id"], "label": "Office switch"}]
        print("UniFi Network on the same console: its own provider, relay port, site list and device list")

        # A paired agent's grant goes through the same relay.
        code = call("pairings", {})["code"]
        token = call("pair", dict(code=code, name="relay-lab"), token=None)["token"]
        call("agents", dict(agents=["main"]), token=token)
        main = next(a for a in call("agents")["agents"] if a["name"] == "main")
        rules = call("rules/starter", dict(agent=main["id"], resource=camera["id"]))["rules"]
        assert [r["operation"] for r in rules] == ["view"], rules
        session = secrets.token_hex(32)
        agent = {"X-Pirlo-Agent": "main", "X-Pirlo-Session": session}
        # The agent names one camera from the console's list; another camera's routes stay closed.
        view = dict(resource=camera["id"], operation="view", purpose="Relay lab", seconds=120, values=dict(camera=CAMERAS[0]["id"]))
        call("grants", {**view, "values": dict(camera="f" * 24)}, token=token, headers={**agent, "X-Pirlo-Call": "call-0"},
             expected=422)
        g = call("grants", view, token=token, headers={**agent, "X-Pirlo-Call": "call-1"})
        assert g["names"] == {"camera": "Front Door"}, g
        endpoint = g["scope"]["policy"]["network_policies"][camera["provider"]]["endpoints"][0]
        assert endpoint["host"] == "host.openshell.internal" and endpoint["port"] == RELAY_PORTS[0], endpoint
        call(f"grants/{g['id']}/decision", dict(revision=g["revision"], decision="approve"))
        for _ in range(400):
            g = call("grants/" + g["id"], token=token, headers=agent)
            if g["state"] == "active":
                break
            assert g["state"] in ("requested", "approved", "provisioning"), g
            time.sleep(0.25)
        device.ledger.clear()
        program = "\n".join([
            "import http.client, json, os",
            f"c = http.client.HTTPSConnection('host.openshell.internal', {RELAY_PORTS[0]}, timeout=15)",
            f"for path in ('/proxy/protect/integration/v1/cameras', '/proxy/protect/integration/v1/cameras/{CAMERAS[1]['id']}/snapshot'):",
            "    c.request('GET', path, headers={'X-API-Key': os.environ['PROTECT_API_KEY']})",
            "    r = c.getresponse()",
            "    body = r.read()",
            "    print(r.status, len(body))",
            "    if r.status == 200: open(os.path.join(os.environ['PIRLO_OUT'], 'cameras.json'), 'wb').write(body)",
        ])
        result = call(f"grants/{g['id']}/execute", dict(code=program), token=token, headers=agent)
        statuses = [int(line.split()[0]) for line in result["output"].split("\n") if line.strip()]
        assert statuses == [200, 403], result
        # A file the code saved comes back with the run, typed by its bytes.
        assert [(f["name"], f["type"]) for f in result.get("files", [])] == [("cameras.json", "text/plain")], result
        assert device.ledger == [("/proxy/protect/integration/v1/cameras", True)], device.ledger
        call(f"grants/{g['id']}/release", {}, token=token, headers=agent)
        print("Agent grant: its code saw a placeholder; the camera list reached the console with the key and came back as a file, another camera's snapshot was refused")

        # The console's certificate changes: the relay refuses before any byte reaches it.
        device.shutdown()
        device.server_close()
        device = serve(work, "replaced")
        cleanup.callback(device.shutdown)
        assert tested(camera["id"]) != "ok"
        assert device.ledger == [], device.ledger
        blocked = item(camera["id"])
        assert blocked["pinFailed"], blocked
        call("grants", {**view, "seconds": 60}, token=token, headers={**agent, "X-Pirlo-Call": "call-2"}, expected=409)
        assert call("vault/inspect", dict(host=LAN, port=443))["sha256"] == other
        call(f"vault/{camera['id']}/trust", dict(pin=other))
        assert tested(camera["id"]) == "ok"
        assert ("/proxy/protect/integration/v1/meta/info", True) in device.ledger, device.ledger
        print("New certificate: refused with nothing sent, blocked until the owner trusted it, then working again")

        for i in (camera, network):
            call(f"vault/{i['id']}/remove", {})
        stopped = subprocess.run(["sh", "-c", f"ss -ltn | grep -c ':{RELAY_PORTS[0]} '"], capture_output=True, text=True)
        assert stopped.stdout.strip() == "0", "relay still listening after removal"

        # Custody: no key in Pirlo's database, log or any response.
        needle = KEY.encode()
        assert not any(needle in body for body in responses), "key in an API response"
        assert needle not in log.read_bytes(), "key in the controller log"
        assert needle not in (work / "relay.db").read_bytes(), "key in Pirlo's database"
        print("PASS: pinned relay with real OpenShell; no key in Pirlo's database, log or responses")


if __name__ == "__main__":
    run(Path(sys.argv[1]))
