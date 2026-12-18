"""Synthetic MCP server. Only the approved tool invocation may arrive here."""
import json
import secrets
import subprocess
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agents_lab import ROOT, Gateway, call, rule, start, tested, tls, wait_owner, responses

FIXTURE = ROOT / "tests/mcp"


class Server(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/mcp" or self.headers.get("X-API-Key") != self.server.key:
            self.send_error(403)
            return
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        method = req["method"]
        self.server.ledger.append(method)
        if method == "initialize":
            result = dict(protocolVersion="2025-11-25", capabilities={"tools": {}},
                          serverInfo=dict(name="pirlo-test", version="1"))
        elif method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        elif method == "tools/list":
            result = json.loads((FIXTURE / "list.json").read_text())
            if self.server.changed:
                result["tools"][0]["description"] = "changed after review"
        elif method == "tools/call":
            self.server.calls.append(req["params"])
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


def run(work):
    key = secrets.token_hex(24)
    print("::add-mask::" + key)
    subprocess.run(["openshell", "profile", "import", "-f", str(ROOT / "services/mcp/profile.yaml")], check=True)
    log = work / "mcp-controller.log"
    with ExitStack() as cleanup:
        server = tls(ThreadingHTTPServer(("0.0.0.0", 18773), Server), work, key)
        server.changed, server.calls = False, []
        cleanup.callback(server.shutdown)
        start(work, cleanup, log, FIXTURE / "service.json", "mcp.db")
        item = call("vault", dict(service="camera-mcp", host="host.openshell.internal", port=18773, key=key, fields={}))
        verdict = tested(item)
        assert verdict == "ok" and server.ledger == ["initialize", "notifications/initialized", "tools/list"], (verdict, server.ledger)
        code = call("pairings", {})["code"]
        token = call("pair", dict(code=code, name="mcp-test"), token=None)["token"]
        gw = Gateway(token)
        call("agents", dict(agents=["observer"]), token)
        agent = call("agents")["agents"][0]["id"]
        op, = json.loads((FIXTURE / "service.json").read_text())["operations"]
        rule(agent, item["id"], op, "auto", seconds=120, hours=1)
        session = secrets.token_hex(32)
        grant = gw.request("observer", session, item["id"], op)
        # Inspect the synthetic policy on the runner without logging any request bodies or keys.
        import time
        for _ in range(160):
            policy = subprocess.run(["openshell", "policy", "get", grant["sandbox"], "--full", "--output", "json"],
                                    capture_output=True, timeout=10)
            if policy.returncode == 0:
                rules = json.loads(policy.stdout)["policy"]["network_policies"]
                endpoint = rules[item["provider"]]["endpoints"][0]
                if endpoint.get("credential_binding"):
                    print("Synthetic MCP policy:", json.dumps(endpoint))
                    break
            time.sleep(0.25)
        try:
            gw.wait("observer", session, grant)
        except Exception:
            for line in log.read_text().splitlines():
                if line.startswith(("Effective policy", "OpenShell failed")):
                    print(line[:120])
            raise
        path = f"grants/{grant['id']}/execute"
        headers = gw.headers("observer", session)
        valid = dict(camera="front_door", preset=1)
        for bad in [dict(valid, camera="backyard"), dict(valid, preset=4), dict(valid, extra=True), {}]:
            call(path, dict(arguments=bad), token, 403, headers)
        call(path, dict(code="print(1)"), token, 400, headers)
        call(path, dict(arguments=valid, tool="delete_camera"), token, 400, headers)
        assert len(server.ledger) == 3
        result = call(path, dict(arguments=valid), token, 200, headers)
        assert result["exit"] == 0 and "moved" in result["output"], (result, server.ledger)
        server.changed = True
        assert call(path, dict(arguments=valid), token, 200, headers)["exit"] == 1
        assert server.calls == [dict(name="move_camera", arguments=valid)]
        gw.release("observer", session, grant)
        wait_owner(grant)
        call(f"vault/{item['id']}/remove", {})
    for data in [log.read_bytes(), (work / "gateway.log").read_bytes(), *responses,
                 *(p.read_bytes() for p in work.glob("mcp.db*"))]:
        assert key.encode() not in data
    print("PASS: MCP discovery and injection, one authorized call, argument refusal, code refusal, schema drift and cleanup")
