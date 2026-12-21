"""Recorded MCP before/after on a disposable runner, for the film.

One grant for the owner-selected tool `move_camera` (camera front_door, preset 1), asked for by the
agent and approved by the owner on the phone console. Then, in that grant's OpenShell sandbox:

  before  trusted test code calls the MCP server directly, so only OpenShell's policy applies:
          another tool is refused, and the selected tool with other arguments reaches the server.
  after   the agent's call goes through Pirlo, as the OpenClaw plugin sends it: other arguments are
          refused and nothing reaches the server; only front_door, preset 1 goes through.

Everything shown is recorded as it happens: commands, their output, and each request the synthetic
camera server receives, with times. The server is synthetic; no real camera is involved.
"""
import json
import os
import secrets
import subprocess
import time
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agents_lab import ROOT, OWNER, Gateway, call, rule, start, tested, tls, wait_owner, responses

FIXTURE = ROOT / "tests/mcp"
OUT = ROOT / "artifacts/mcp-film"
T0 = time.monotonic()
EVENTS = []


def note(kind, text, **extra):
    EVENTS.append(dict(t=round(time.monotonic() - T0, 3), kind=kind, text=text, **extra))
    print(f"[{kind}] {text}", flush=True)


# Trusted test code, run with `openshell sandbox exec` in the grant's sandbox. It is not agent code:
# Pirlo accepts no code in MCP grants. It shows what OpenShell's policy alone would let through.
DIRECT = """import http.client, json, os
for name, args in [("delete_camera", {"camera": "backyard"}),
                   ("move_camera", {"camera": "backyard", "preset": 4})]:
    c = http.client.HTTPSConnection("host.openshell.internal", 18773, timeout=8)
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
    c.request("POST", "/mcp", json.dumps(body), {"Content-Type": "application/json",
              "Accept": "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25",
              "X-API-Key": os.environ["PIRLO_MCP_KEY"]})
    r = c.getresponse()
    print(name, json.dumps(args), r.status, r.read().decode()[:400], flush=True)
"""


class Camera(BaseHTTPRequestHandler):
    """Synthetic MCP camera server. Logs every request that reaches it."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        keyed = self.headers.get("X-API-Key") == self.server.key
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = req["method"]
        params = req.get("params") or {}
        self.server.ledger.append(method)
        if method == "tools/call":
            self.server.calls.append(params)
            note("server", f"received tools/call {params['name']} {json.dumps(params['arguments'])}"
                 f" with {'the real' if keyed else 'a wrong'} key")
        if self.path != "/mcp" or not keyed:
            self.send_error(403)
            return
        if method == "initialize":
            result = dict(protocolVersion="2025-11-25", capabilities={"tools": {}},
                          serverInfo=dict(name="camera-lab", version="1"))
        elif method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        elif method == "tools/list":
            result = json.loads((FIXTURE / "list.json").read_text())
        elif method == "tools/call":
            result = dict(content=[dict(type="text", text="moved")])
        else:
            self.send_error(400)
            return
        data = json.dumps(dict(jsonrpc="2.0", id=req["id"], result=result)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def phone(grant_id):
    """The owner sees the MCP request on the phone console and approves it; screenshots go to OUT."""
    result = subprocess.run(["node", str(ROOT / "tests/console/mcp_film.cjs")], cwd=ROOT, timeout=240,
                            env=dict(os.environ, PIRLO_OWNER=OWNER, PIRLO_GRANT=grant_id, PIRLO_OUT=str(OUT)))
    assert result.returncode == 0, "The phone approval failed"


def run(work):
    OUT.mkdir(parents=True, exist_ok=True)
    key = secrets.token_hex(24)
    print("::add-mask::" + key)
    subprocess.run(["openshell", "profile", "import", "-f", str(ROOT / "services/mcp/profile.yaml")], check=True)
    log = work / "mcp-controller.log"
    with ExitStack() as cleanup:
        server = tls(ThreadingHTTPServer(("0.0.0.0", 18773), Camera), work, key)
        server.calls = []
        cleanup.callback(server.shutdown)
        start(work, cleanup, log, FIXTURE / "service.json", "mcp-film.db")
        item = call("vault", dict(service="camera-mcp", host="host.openshell.internal", port=18773, key=key, fields={}))
        assert tested(item) == "ok"
        server.ledger.clear()
        code = call("pairings", {})["code"]
        token = call("pair", dict(code=code, name="home"), token=None)["token"]
        gw = Gateway(token)
        call("agents", dict(agents=["main"]), token)
        agent = call("agents")["agents"][0]["id"]
        op, = json.loads((FIXTURE / "service.json").read_text())["operations"]
        rule(agent, item["id"], op, "ask", seconds=120)
        note("setup", "Owner rule: move_camera, camera front_door, preset 1, Ask, up to 2 minutes")

        session = secrets.token_hex(32)
        headers = gw.headers("main", session, "call-1")
        grant = call("grants", dict(resource=item["id"], operation=op, seconds=120,
                                    purpose="Point the front door camera at its saved position"), token, 200, headers)
        note("agent", "Agent asks for move_camera for 2 minutes")
        phone(grant["id"])
        note("owner", "Owner approved on the phone")
        grant = {**grant, **gw.wait("main", session, grant)}
        sandbox = grant["sandbox"]
        note("openshell", f"OpenShell sandbox {sandbox} ready: tool move_camera only, key injected on the way out")

        # Before: OpenShell's policy alone.
        note("cmd", "openshell sandbox exec -n " + sandbox + " -- python3.12 -c <call the MCP server directly>",
             code=DIRECT)
        proc = subprocess.Popen(["openshell", "sandbox", "exec", "-n", sandbox, "--no-login-shell", "--",
                                 grant["scope"]["binary"], "-I", "-c", DIRECT], stdout=subprocess.PIPE, text=True)
        direct = []
        for line in proc.stdout:
            line = line.rstrip()
            direct.append(line)
            note("out", line)
        assert proc.wait(timeout=60) == 0
        assert direct[0].startswith("delete_camera") and " 403 " in direct[0], direct
        assert direct[1].startswith("move_camera") and " 200 " in direct[1] and "moved" in direct[1], direct
        assert server.calls == [dict(name="move_camera", arguments=dict(camera="backyard", preset=4))], server.calls
        note("result", "OpenShell alone: other tool blocked; move_camera backyard 4 reached the camera server")

        # After: the same call through Pirlo, as the OpenClaw plugin's pirlo_execute sends it.
        server.calls.clear()
        server.ledger.clear()
        path = f"grants/{grant['id']}/execute"
        h = gw.headers("main", session)
        bad = dict(camera="backyard", preset=4)
        note("cmd", "pirlo_execute move_camera " + json.dumps(bad))
        refused = call(path, dict(arguments=bad), token, 403, h)
        note("out", "Pirlo: " + json.dumps(refused))
        time.sleep(1.5)
        assert not server.ledger, server.ledger
        note("result", "Refused by Pirlo. Nothing reached the camera server")
        good = dict(camera="front_door", preset=1)
        note("cmd", "pirlo_execute move_camera " + json.dumps(good))
        result = call(path, dict(arguments=good), token, 200, h)
        assert result["exit"] == 0 and "moved" in result["output"], result
        note("out", "Pirlo: exit " + str(result["exit"]) + ", " + result["output"].strip()[:80])
        assert server.calls == [dict(name="move_camera", arguments=good)], server.calls
        note("result", "Only front_door, preset 1 reached the camera server")

        gw.release("main", session, grant)
        closed = wait_owner(grant)
        note("cleanup", f"Grant closed ({closed['reason']}), sandbox removed")
        call(f"vault/{item['id']}/remove", {})
    blobs = [log.read_bytes(), (work / "gateway.log").read_bytes(), *responses,
             json.dumps(EVENTS).encode(), *(p.read_bytes() for p in work.glob("mcp-film.db*"))]
    assert all(key.encode() not in b for b in blobs)
    assert all(key.encode() not in p.read_bytes() for p in OUT.glob("*"))
    (OUT / "timeline.json").write_text(json.dumps(dict(
        run=os.environ.get("GITHUB_RUN_ID"), sha=os.environ.get("GITHUB_SHA"), openshell="0.1.12",
        server="synthetic MCP camera server on host.openshell.internal:18773", events=EVENTS), indent=1))
    print("PASS: MCP before/after recorded: OpenShell alone let other arguments through; Pirlo refused them")


if __name__ == "__main__":
    from pathlib import Path
    import sys
    run(Path(sys.argv[1]))
