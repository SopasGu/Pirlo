"""Paired agents against live OpenShell: several services and Vault items at once, owner rules per agent.

Pirlo runs in paired mode with three adapters and four Vault items: two Protect consoles holding
different keys, the status service and a UniFi Network mock. The lab plays the OpenClaw gateway over
HTTP, exactly as the plugin does, and every grant runs its code through Pirlo in a real sandbox.
Every key is synthetic. Nothing Pirlo stores, logs or returns may contain one.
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
BASE = "http://127.0.0.1:18767/v1/"
OWNER = secrets.token_hex(32)
CLIENT = secrets.token_hex(32)
SOUTH_KEY = "south-" + secrets.token_hex(24)
STATUS_KEY = "status-" + secrets.token_hex(24)
NETWORK_KEY = "network-" + secrets.token_hex(24)
SITE = "88f7af54-98f8-306a-a1c7-c9349722b1f6"
OTHER_SITE = "0b8f2c4e-1d3a-4f5b-9c6d-7e8f9a0b1c2d"
for value in (OWNER, CLIENT, SOUTH_KEY, STATUS_KEY, NETWORK_KEY):
    print("::add-mask::" + value)
responses = []


def call(path, payload=None, token=OWNER, expected=200, headers=None):
    request = Request(BASE + path, data=json.dumps(payload).encode() if payload is not None else None,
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


class Gateway:
    """What the OpenClaw plugin sends: its token, and the agent and session from its runtime."""

    def __init__(self, token):
        self.token = token
        self.calls = 0

    def headers(self, agent, session, call_id=None):
        h = {"X-Pirlo-Agent": agent, "X-Pirlo-Session": session}
        if call_id:
            h["X-Pirlo-Call"] = call_id
        return h

    def request(self, agent, session, resource, operation, seconds=120, expected=200):
        self.calls += 1
        return call("grants", dict(resource=resource, operation=operation, purpose="Agents lab", seconds=seconds),
                    self.token, expected, self.headers(agent, session, f"call-{self.calls}"))

    def get(self, agent, session, grant, expected=200):
        return call("grants/" + grant["id"], token=self.token, expected=expected, headers=self.headers(agent, session))

    def wait(self, agent, session, grant, states=("active",)):
        for _ in range(400):
            record = self.get(agent, session, grant)
            if record["state"] in states:
                return record
            assert record["state"] in ("requested", "approved", "provisioning", "closing"), record
            time.sleep(0.25)
        raise TimeoutError(record)

    def run(self, agent, session, grant, code, expected=200):
        return call(f"grants/{grant['id']}/execute", dict(code=code), self.token, expected,
                    self.headers(agent, session))

    def release(self, agent, session, grant):
        return call(f"grants/{grant['id']}/release", {}, self.token, headers=self.headers(agent, session))


# Worker code: each line is one request; OpenShell decides whether the real key goes out.
# A request OpenShell refuses comes back as 403, or as a failed tunnel for a port the policy does not name.
PROGRAM = """
import http.client, os
for port, method, path in {calls!r}:
    c = http.client.HTTPSConnection("host.openshell.internal", port, timeout=15)
    try:
        c.request(method, path, headers={{{header!r}: os.environ.get({variable!r}, "missing")}})
        r = c.getresponse()
        r.read()
        print(port, r.status)
    except Exception as error:
        print(port, "blocked:" + type(error).__name__)
"""


def program(header, variable, calls):
    return PROGRAM.format(header=header, variable=variable, calls=calls)


def statuses(result):
    assert result["exit"] == 0, result
    return [line.split(" ", 1)[1] for line in result["output"].strip().splitlines()]


# Each part runs in child processes, so the program outlives the one the kernel stops and can report it.
GREEDY = """
import os, time
read, write = os.pipe()
if not (child := os.fork()):
    held = []
    for step in range(1, 65):
        held.append(bytearray(b"x") * (64 << 20))
        os.write(write, bytes([step]))
    os._exit(0)
os.close(write)
_, status = os.waitpid(child, 0)
print("memory", os.WTERMSIG(status), len(os.read(read, 64)) * 64)
start = time.monotonic()
children = []
for _ in range(4):
    if not (child := os.fork()):
        while time.monotonic() - start < 5:
            pass
        os._exit(0)
    children.append(child)
for child in children:
    os.waitpid(child, 0)
used = os.times()
print("processors", round((used.children_user + used.children_system) / (time.monotonic() - start), 2))
"""


def caps(sandbox):
    """The processors, memory (MiB) and process limit Docker enforces on a sandbox's container, and its peak memory."""
    found = subprocess.run(["docker", "ps", "-q", "--no-trunc", "--filter", "label=openshell.ai/isolation-role=sandbox",
                            "--filter", "label=openshell.ai/sandbox-name=" + sandbox],
                           capture_output=True, text=True, check=True).stdout.split()
    assert len(found) == 1, (sandbox, found)
    host = json.loads(subprocess.run(["docker", "inspect", found[0]], capture_output=True, text=True, check=True).stdout)[0]["HostConfig"]
    peak = next(Path("/sys/fs/cgroup").glob(f"**/docker-{found[0]}.scope/memory.peak"), None)
    return host["NanoCpus"] / 1e9, host["Memory"] >> 20, host["PidsLimit"], int(peak.read_text()) >> 20 if peak else None


def refused(outcomes):
    return all(o == "403" or o.startswith("blocked:") for o in outcomes)


class Network(BaseHTTPRequestHandler):
    """The UniFi Network mock: application info, sites and one site's connected clients."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        server = self.server
        authenticated = self.headers.get("X-API-Key") == server.key
        with server.lock:
            server.ledger.append((self.command, self.path, authenticated))
        root = "/proxy/network/integration/v1"
        path = self.path.split("?", 1)[0]
        status, body = 404, {"error": "not found"}
        if not authenticated:
            status, body = 401, {"error": "unauthorized"}
        elif path == root + "/info":
            status, body = 200, {"applicationVersion": "10.6.102"}
        elif path == root + "/sites":
            status, body = 200, {"offset": 0, "limit": 25, "count": 1, "totalCount": 1, "data": [{"id": SITE, "name": "Home"}]}
        elif path == f"{root}/sites/{SITE}/clients":
            status, body = 200, {"offset": 0, "limit": 25, "count": 1, "totalCount": 1,
                                 "data": [{"type": "WIRED", "name": "doorbell", "ipAddress": "192.168.1.40"}]}
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_POST = do_PATCH = do_PUT = do_DELETE = do_GET


def tls(server, work, key):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(work / "server.pem", work / "server.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.key, server.lock, server.ledger = key, threading.Lock(), []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def start(work, cleanup, log, service_file=None, database="agents.db"):
    files = ",".join(str(ROOT / "services" / name / "operations.yaml") for name in ("protect-lab", "status-lab", "network-lab"))
    env = {k: v for k, v in os.environ.items() if not (k.startswith("PIRLO_") and k.endswith("_TOKEN"))}
    env.update(PIRLO_DB=str(work / database), PIRLO_OWNER_TOKEN=OWNER, PIRLO_CLIENT_TOKEN=CLIENT,
               PIRLO_SERVICES=str(service_file or files), PIRLO_PAIRED="1")
    env.pop("PIRLO_SERVICE", None)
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
            call("agents")
            return stop
        except URLError:
            time.sleep(0.25)
    raise TimeoutError("Controller did not become ready")


def providers():
    raw = subprocess.check_output(["openshell", "provider", "list", "--output", "json"], timeout=30)
    return {p["name"] for p in json.loads(raw)["providers"]}


def tested(item):
    call(f"vault/{item['id']}/test", {})
    for _ in range(240):
        current = next(i for i in call("vault")["items"] if i["id"] == item["id"])
        if current["busy"] is None:
            return current["test"]["result"]
        time.sleep(0.5)
    raise TimeoutError("Vault test did not finish")


def wait_owner(grant, state="closed"):
    for _ in range(400):
        record = next(g for g in call("grants") if g["id"] == grant["id"])
        if record["state"] == state:
            return record
        time.sleep(0.25)
    raise TimeoutError(record)


def rule(agent, resource, operation, mode, **extra):
    view = call("agents")
    current = next((r for r in view["rules"] if r["agent"] == agent and r["resource"] == resource
                    and r["operation"] == operation), None)
    return call("rules", dict(agent=agent, resource=resource, operation=operation, mode=mode,
                              revision=current["revision"] if current else "", **extra))


def run(work, server, key, front):
    """`server` is the Protect mock on 18766 holding `key`: the north console."""
    from protect_mock import serve
    cli = lambda *args: subprocess.run(["openshell", *args], check=True, timeout=120)
    for profile in ("protect-mock", "status-lab", "network"):
        cli("profile", "import", "-f", str(ROOT / "services" / profile / "profile.yaml"))
    log = work / "agents-controller.log"
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(work / "server.pem", work / "server.key")
    south = serve(SOUTH_KEY, address=("0.0.0.0", 18772), context=context)
    from vault_lab import Status
    status = tls(ThreadingHTTPServer(("0.0.0.0", 18769), Status), work, STATUS_KEY)
    network = tls(ThreadingHTTPServer(("0.0.0.0", 18771), Network), work, NETWORK_KEY)

    with ExitStack() as cleanup:
        for s in (south, status, network):
            cleanup.callback(s.shutdown)
        stop = start(work, cleanup, log)

        # Four Vault items, three adapters, two consoles of one adapter with different keys.
        camera = dict(service="camera", host="host.openshell.internal", fields=dict(camera="demo", preset="1"))
        north_item = call("vault", dict(camera, port=18766, key=key))
        south_item = call("vault", dict(camera, port=18772, key=SOUTH_KEY))
        status_item = call("vault", dict(service="status-api", host="host.openshell.internal", port=18769,
                                         fields=dict(site="north"), key=STATUS_KEY))
        network_item = call("vault", dict(service="network", host="host.openshell.internal", port=18771,
                                          fields=dict(site=SITE), key=NETWORK_KEY))
        items = (north_item, south_item, status_item, network_item)
        assert len({i["provider"] for i in items}) == 4
        assert {i["provider"] for i in items} <= providers()
        assert [tested(i) for i in items] == ["ok"] * 4
        print("Four Vault items on three adapters, each with its own OpenShell provider, tested through injection")

        # Pairing: one code, used once. New agents may only make first requests; with those off, they get nothing.
        code = call("pairings", {})["code"]
        token = call("pair", dict(code=code, name="lab-gateway"), token=None)["token"]
        call("pair", dict(code=code, name="again"), token=None, expected=403)
        gw = Gateway(token)
        call("agents", dict(agents=["front", "patrol"]), token)
        view = call("agents")
        enrolled = {a["name"]: a["id"] for a in view["agents"]}
        A, B = secrets.token_hex(32), secrets.token_hex(32)
        offered = call("access", token=token, headers=gw.headers("front", A))
        assert offered and {c["mode"] for c in offered} == {"first"}, offered
        call("settings/first-ask", dict(on=False))
        assert call("access", token=token, headers=gw.headers("front", A)) == []
        gw.request("front", A, north_item["id"], "front", expected=403)
        call("grants", dict(resource=north_item["id"], operation="front", purpose="x", seconds=60, agent="patrol"),
             token, 400, gw.headers("front", A, "call-x"))
        call("grants", dict(resource=north_item["id"], operation="front", purpose="x", seconds=60, agent="x", task="t"),
             CLIENT, 403)
        print("Paired with a single-use code; new agents had no access and no client could name an agent")

        # The owner's rules.
        rule(enrolled["front"], north_item["id"], "front", "auto", seconds=300, hours=1)
        rule(enrolled["front"], south_item["id"], "front", "ask", seconds=120)
        rule(enrolled["front"], status_item["id"], "read", "ask", seconds=120)
        rule(enrolled["patrol"], network_item["id"], "clients", "auto", seconds=300, hours=1)
        cells = call("access", token=token, headers=gw.headers("front", A))
        assert sorted((c["resource"], c["mode"]) for c in cells) == sorted(
            [(north_item["id"], "auto"), (south_item["id"], "ask"), (status_item["id"], "ask")])

        # Concurrent grants: front holds two in one session, patrol one on another service.
        north_grant = gw.request("front", A, north_item["id"], "front")
        assert north_grant["state"] == "approved"
        south_grant = gw.request("front", A, south_item["id"], "front")
        assert south_grant["state"] == "requested"
        call(f"grants/{south_grant['id']}/decision", dict(revision=south_grant["revision"], decision="approve"))
        patrol_grant = gw.request("patrol", B, network_item["id"], "clients")
        for agent, session, g in (("front", A, north_grant), ("front", A, south_grant), ("patrol", B, patrol_grant)):
            gw.wait(agent, session, g)
        live = {g["sandbox"] for g in call("grants") if g["state"] == "active"}
        assert len(live) == 3, live
        # Another session, or another agent, cannot see a grant.
        gw.get("front", B, north_grant, expected=404)
        gw.get("patrol", A, north_grant, expected=404)

        # Each console's key reaches only that console.
        snapshot = "/proxy/protect/integration/v1/cameras/demo/snapshot"
        server.ledger.clear()
        south.ledger.clear()
        north_out = statuses(gw.run("front", A, north_grant, program("X-API-Key", "PROTECT_API_KEY", [
            (18766, "GET", snapshot), (18772, "GET", snapshot),
            (18771, "GET", f"/proxy/network/integration/v1/sites/{SITE}/clients")])))
        assert north_out[0] == "200" and refused(north_out[1:]), north_out
        south_out = statuses(gw.run("front", A, south_grant, program("X-API-Key", "PROTECT_API_KEY", [
            (18772, "GET", snapshot), (18766, "GET", snapshot)])))
        assert south_out[0] == "200" and refused(south_out[1:]), south_out
        assert server.ledger == [(("GET", "/demo/snapshot"), True)], server.ledger
        assert south.ledger == [(("GET", "/demo/snapshot"), True)], south.ledger
        assert not server.key_elsewhere and not south.key_elsewhere
        # Network: read only, one site.
        network.ledger.clear()
        clients = f"/proxy/network/integration/v1/sites/{SITE}/clients"
        net_out = statuses(gw.run("patrol", B, patrol_grant, program("X-API-Key", "NETWORK_API_KEY", [
            (18771, "GET", clients), (18771, "GET", clients + "?limit=200"),
            (18771, "GET", f"/proxy/network/integration/v1/sites/{OTHER_SITE}/clients"),
            (18771, "POST", clients), (18766, "GET", snapshot)])))
        assert net_out[:2] == ["200", "200"] and refused(net_out[2:]), net_out
        assert network.ledger == [("GET", clients, True), ("GET", clients + "?limit=200", True)], network.ledger
        print("Three concurrent grants: each Protect key reached only its own console; Network read one site only")

        # Narrowing: Automatic becomes Ask, so the automatic grant closes; the owner-approved one stays.
        rule(enrolled["front"], north_item["id"], "front", "ask", seconds=300)
        assert wait_owner(north_grant)["reason"] == "policy_changed"
        assert gw.get("front", A, south_grant)["state"] == "active"
        # A stale request: pending under Ask, then the owner chooses Never.
        stale = gw.request("front", A, status_item["id"], "read")
        assert stale["state"] == "requested"
        rule(enrolled["front"], status_item["id"], "read", "never")
        record = gw.get("front", A, stale)
        assert (record["state"], record["reason"]) == ("denied", "policy_changed"), record
        print("A downgrade closed the automatic grant, left the approved one, and denied the stale request")

        # Session A ends: its grants and pending requests go; patrol's session is untouched.
        pending = gw.request("front", A, south_item["id"], "front")
        call("sessions/end", {}, token, headers=gw.headers("front", A))
        assert wait_owner(south_grant)["reason"] == "released"
        assert gw.get("front", A, pending)["reason"] == "session_ended"
        assert gw.get("patrol", B, patrol_grant)["state"] == "active"
        # The agent can ask again in a new session, and release when done.
        C = secrets.token_hex(32)
        again = gw.request("front", C, south_item["id"], "front")
        call(f"grants/{again['id']}/decision", dict(revision=again["revision"], decision="approve"))
        greedy = gw.wait("front", C, again)
        # A greedy program is held to its sandbox's share, and its grant still works afterwards.
        cpu, memory, processes, _ = caps(greedy["sandbox"])
        assert (cpu, memory) == (1, 512) and processes and processes > 0, (cpu, memory, processes)
        ran = gw.run("front", C, again, GREEDY)
        assert ran["exit"] == 0, ran
        report = dict(line.split(" ", 1) for line in ran["output"].strip().splitlines())
        signal, reached = map(int, report["memory"].split())
        # Docker lets a container swap as much again, where the machine has swap.
        assert signal == 9 and reached <= 1024, report
        assert float(report["processors"]) < 1.3, report
        ran = gw.run("front", C, again, 'held = [bytearray(b"x") * (64 << 20) for _ in range(64)]')
        assert ran["exit"] is None and "memory" in ran["output"], ran
        after = statuses(gw.run("front", C, again, program("X-API-Key", "PROTECT_API_KEY", [(18772, "GET", snapshot)])))
        assert after == ["200"], after
        print(f"Caps: 1 processor, 512 MiB, {processes} processes. A program was stopped after {reached} MiB, four busy "
              f"processes got {report['processors']} processors, and the grant still worked")
        gw.release("front", C, again)
        assert wait_owner(again)["reason"] == "released"
        print("Ending a session released only its grants; the agent reacquired and released in a new session")

        # A restart keeps paired rules and checks live grants again.
        stop()
        stop = start(work, cleanup, log)
        assert gw.get("patrol", B, patrol_grant)["state"] == "active"
        # Unpairing takes everything behind the gateway away.
        call(f"gateways/{view['gateways'][0]['id']}/revoke", {})
        assert wait_owner(patrol_grant)["reason"] == "policy_changed"
        call("access", token=token, expected=401, headers=gw.headers("patrol", B))
        assert not [r for r in call("agents")["rules"]]
        print("After a restart the grant was still checked; unpairing closed it and removed every rule")

        # The owner's phone: pair, rules with Automatic confirmation, Ask with a denial, Never, unpair.
        phone = subprocess.run(["node", str(ROOT / "tests/console/agents.cjs")], cwd=ROOT, timeout=300,
                               env=dict(os.environ, PIRLO_OWNER=OWNER))
        assert phone.returncode == 0, "The phone Agents run failed"

        for item in items:
            call(f"vault/{item['id']}/remove", {})
        assert not ({i["provider"] for i in items} & providers())
        stop()

    stored = b"".join(p.read_bytes() for p in work.glob("agents.db*"))
    logged = log.read_bytes()
    gateway_log = (work / "gateway.log").read_bytes()
    for secret in (key, SOUTH_KEY, STATUS_KEY, NETWORK_KEY, token):
        needle = secret.encode()
        assert needle not in stored, "secret in database"
        assert needle not in logged, "secret in controller log"
        if secret != token:
            assert needle not in gateway_log, "key in the OpenShell gateway log"
            assert not any(needle in body for body in responses), "key in an API response"
    print("PASS: paired agents, several services and same-adapter consoles; no key in Pirlo's database, log or responses")
