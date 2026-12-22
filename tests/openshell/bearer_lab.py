"""Bearer tokens against live OpenShell 0.1.12, with a synthetic token and a stand-in service.

prove() uses OpenShell alone, before any Pirlo code: where the token goes, where it never goes, what
the sandbox and the logs hold, and what the same process can do after revocation.

grants() then runs two whole grants through Pirlo with the same profile: a service imported from an OpenAPI
description, and an MCP server. For each: add the token, test it, request, approve, use, refuse what was not
approved, revoke, confirm closed.
"""
import base64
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
from urllib.parse import quote, unquote

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
HOST, PORT, UNBOUND_PORT, CLOSED_PORT = "host.openshell.internal", 18774, 18775, 18776
PYTHON = "/usr/local/bin/python3.12"
VARIABLE = "PIRLO_BEARER_TOKEN"
PROFILE = ROOT / "services/bearer/profile.yaml"
# 64 hex digits, so the custody scan can look for it by prefix and digest without being given it.
TOKEN = secrets.token_hex(32)
# The shape and size of a large signed token: three base64url parts, 4,096 characters.
LONG = ".".join(secrets.token_urlsafe(n) for n in (60, 2700, 312))[:4096]
for value in (TOKEN, LONG):
    print("::add-mask::" + value)
assert len(LONG) == 4096
ROUTES = [("GET", "/v1/notes"), ("POST", "/v1/search")]


def forms(token):
    """The token as it could appear in a request, a log or a file."""
    raw = token.encode()
    found = {raw, quote(token, safe="").encode(), token.encode("utf-16-le"), raw[::-1]}
    # base64 at each alignment, without the characters that depend on what surrounds the token.
    for shift in range(3):
        found.add(base64.b64encode(b"x" * shift + raw)[4 if shift else 0:-4])
    if len(token) == 64:
        found |= {token.upper().encode(), bytes.fromhex(token)}
    return found


def holds(data, *tokens):
    data = data if isinstance(data, bytes) else data.encode()
    return any(form in data for token in tokens for form in forms(token))


class Service(BaseHTTPRequestHandler):
    """Records every request whole. Answers only a request that carries exactly one right header."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        sent = self.headers.get_all("Authorization") or []
        with self.server.lock:
            self.server.seen.append(dict(case=self.headers.get("X-Case"), method=self.command, path=self.path,
                                         headers=self.headers.items(), body=body.decode(errors="replace")))
        right = len(sent) == 1 and sent[0] in {"Bearer " + t for t in self.server.tokens}
        data = json.dumps({"ok": True} if right else {"error": "unauthorized"}).encode()
        self.send_response(200 if right else 401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = answer


def serve(address, cert, key, *tokens):
    server = ThreadingHTTPServer(address, Service)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.lock, server.seen, server.tokens = threading.Lock(), [], tokens
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def cli(*args, **options):
    return subprocess.run(["openshell", *args], check=True, timeout=120, **options)


def inside(name, code, *args, timeout=60):
    return subprocess.check_output(["openshell", "sandbox", "exec", "-n", name, "--no-login-shell", "--",
                                    PYTHON, "-I", "-c", code, *args], text=True, timeout=timeout)


def has_reference(name):
    return inside(name, f"import os; print(bool(os.environ.get('{VARIABLE}')))").strip() == "True"


def policy(provider, bound=True):
    from vault_lab import LAN

    def endpoint(host, port, **extra):
        return dict(host=host, port=port, protocol="rest", enforcement="enforce",
                    rules=[dict(allow=dict(method=m, path=p)) for m, p in ROUTES], **extra)
    # The policy opens two more destinations without the credential, so only the binding can keep the token away.
    return dict(version=1, network_policies=dict(notes=dict(binaries=[dict(path=PYTHON)], endpoints=[
        endpoint(HOST, PORT, **(dict(credential_binding=dict(provider=provider)) if bound else {})),
        endpoint(HOST, UNBOUND_PORT), endpoint(LAN, 443, allowed_ips=[LAN + "/32"])])))


def bind(work, name, provider, token, cleanup):
    """A sandbox with the token attached and bound, checked at each step like Pirlo's own grants."""
    cli("provider", "create", "--name", provider, "--type", "pirlo-bearer", "--credential", VARIABLE,
        env={**os.environ, VARIABLE: token})
    cli("sandbox", "create", "--name", name, "--from", os.environ["PIRLO_IMAGE"], "--policy", str(HERE / "probe.yaml"),
        "--no-auto-providers", "--detach", "--", "sleep", "900")
    cleanup.callback(cli, "sandbox", "delete", name)
    assert not has_reference(name)
    cli("sandbox", "provider", "attach", name, provider)
    assert not has_reference(name), "Reference available before binding"
    path = work / (name + ".yaml")
    path.write_text(json.dumps(policy(provider)))
    cli("policy", "set", name, "--policy", str(path), "--wait")
    for _ in range(30):
        if has_reference(name):
            return path
        time.sleep(1)
    raise TimeoutError("The placeholder never became available")


def logs(work, *names):
    """Everything OpenShell and Docker wrote about this run."""
    found = {"gateway.log": (work / "gateway.log").read_bytes()}
    for name in names:
        found["openshell logs " + name] = subprocess.run(["openshell", "logs", name, "-n", "5000"], capture_output=True, timeout=60).stdout
    for box in subprocess.check_output(["docker", "ps", "-aq"], text=True).split():
        for command in ("logs", "inspect"):
            run = subprocess.run(["docker", command, box], capture_output=True, timeout=60)
            found[f"docker {command} {box[:6]}"] = run.stdout + run.stderr
    return found


def summary(text):
    print(text, flush=True)
    if os.getenv("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
            report.write(text + "\n\n")


def authorizations(request):
    return [value for key, value in request["headers"] if key.lower() == "authorization"]


def elsewhere(request, token):
    """Whether the token is anywhere in the request except the Authorization header."""
    rest = [request["path"], unquote(request["path"]), request["body"]]
    rest += [key + ": " + value for key, value in request["headers"] if key.lower() != "authorization"]
    return holds("\n".join(rest), token)


def prove(work):
    from storage import storage
    from vault_lab import LAN, lan_receiver
    with ExitStack() as cleanup:
        # lan_receiver makes the private address and its certificate; this lab's own service answers there.
        lan = lan_receiver(work, TOKEN)
        lan.shutdown()
        lan.server_close()
        pair = (work / "server.pem", work / "server.key")
        service = serve(("0.0.0.0", PORT), *pair, TOKEN, LONG)
        others = {f"{HOST}:{UNBOUND_PORT}": serve(("0.0.0.0", UNBOUND_PORT), *pair, TOKEN),
                  f"{HOST}:{CLOSED_PORT}": serve(("0.0.0.0", CLOSED_PORT), *pair, TOKEN),
                  f"{LAN}:443": serve((LAN, 443), work / "lan.pem", work / "lan.key", TOKEN)}
        for s in (service, *others.values()):
            cleanup.callback(s.server_close)
            cleanup.callback(s.shutdown)

        cli("profile", "lint", "-f", str(PROFILE))
        cli("profile", "import", "-f", str(PROFILE))
        print("Lint and import accepted auth_style: bearer", flush=True)
        path = bind(work, "bearer", "notes-token", TOKEN, cleanup)

        # What the sandbox holds, scanned by prefix and digest.
        report = json.loads(inside("bearer", (HERE / "custody.py").read_text(), TOKEN[:16],
                                   hashlib.sha256(TOKEN.encode()).hexdigest(), "/", "inside", VARIABLE,
                                   timeout=900).strip().splitlines()[-1])
        environment = inside("bearer", "import os; print(dict(os.environ))")
        held = dict(environment=report["env"]["key_hits"], processes=sum(p.get("key_hits", 0) for p in report["processes"]),
                    files=len(report["files"]["key_hits"]))
        print("Placeholder:", inside("bearer", f"import os; print(os.environ['{VARIABLE}'][:22] + '…')").strip(), "| token found:", held,
              "| files read:", report["files"]["scanned"], "| scan control:", report["memory_control"], flush=True)
        assert report["env"]["placeholder_present"] and not any(held.values()) and not holds(environment, TOKEN)
        assert report["files"]["scanned"] > 0

        # One process: every case, then revocation while it runs, then the retries.
        process = subprocess.Popen(["openshell", "sandbox", "exec", "-n", "bearer", "--no-login-shell", "--", PYTHON, "-u", "-I",
                                    "-c", (HERE / "bearer_worker.py").read_text(), HOST, str(PORT), str(UNBOUND_PORT),
                                    str(CLOSED_PORT), LAN], stdout=subprocess.PIPE, text=True)
        cleanup.callback(process.kill)
        output = []
        for line in process.stdout:
            output.append(line)
            if line.strip() == "READY":
                break
        else:
            raise RuntimeError("The worker stopped early: " + "".join(output)[-1500:])
        before = len(service.seen)
        started = time.monotonic()
        path.write_text(json.dumps(policy("notes-token", bound=False)))
        cli("policy", "set", "bearer", "--policy", str(path), "--wait")
        cli("sandbox", "provider", "detach", "bearer", "notes-token", "--wait", "--timeout", "30")
        took = time.monotonic() - started
        cli("sandbox", "exec", "-n", "bearer", "--", "touch", "/tmp/retry")
        output += process.stdout.readlines()
        assert process.wait(timeout=60) == 0 and output[-1].strip() == "DONE", output[-3:]
        assert not has_reference("bearer")
        after = service.seen[before:]

        # A token as long as Pirlo will accept.
        bind(work, "bearer-long", "long-token", LONG, cleanup)
        long_reply = inside("bearer-long", f"""
import http.client, os
c = http.client.HTTPSConnection("{HOST}", {PORT}, timeout=15)
c.request("GET", "/v1/notes", headers={{"X-Case": "long token", "Authorization": "Bearer " + os.environ["{VARIABLE}"]}})
r = c.getresponse(); print(r.status, r.getheaders(), r.read())
""")
        written = logs(work, "bearer", "bearer-long")

    replies = {r["case"]: r for r in (json.loads(line) for line in output if line.startswith("{"))}
    seen = {}
    for request in service.seen:
        seen.setdefault(request["case"], []).append(request)

    def arrived(case):
        got = seen.get(case, [])
        if not got:
            return "no"
        shown = []
        for request in got:
            values = authorizations(request)
            what = ", ".join(v.replace(LONG, "‹token›").replace(TOKEN, "‹token›") if not v.startswith("Basic ") else
                             "Basic ‹" + ("token inside" if TOKEN in base64.b64decode(v[6:]).decode() else "no token") + "›" for v in values)
            shown.append(f"{request['method']} {unquote(request['path']).split('?')[0]}, Authorization: [{what}]")
        return "; ".join(shown)
    rows = [f"| {case} | {r['status']} {json.loads(r['body']).get('error', '') if r.get('body', '').startswith('{') else r.get('detail', '')[:60]} | {arrived(case)} |"
            for case, r in replies.items()]
    summary("### Bearer · one sandbox, one approved token\n\n| Request | Code saw | Reached the service |\n| --- | --- | --- |\n"
            + "\n".join(rows) + f"\n| long token (4,096 characters) | {long_reply.split()[0]} | {arrived('long token')} |")

    # The approved routes: exactly one right header.
    for case in ("approved read", "approved write", "lower-case header name", "before revocation"):
        request, = seen[case]
        assert replies[case]["status"] == 200 and authorizations(request) == ["Bearer " + TOKEN], case
    request, = seen["long token"]
    assert long_reply.startswith("200 ") and authorizations(request) == ["Bearer " + LONG]
    # Nothing arrives at another route or destination.
    for case in ("other path", "other method", "path below", "path segment", "closed port"):
        assert case not in seen and replies[case]["status"] != 200, (case, replies[case]["status"])
    assert replies["unbound port"]["status"] != 200 and replies["unbound host"]["status"] != 200
    for where, server in others.items():
        print("Requests that reached", where + ":", [r["case"] for r in server.seen] or "none", flush=True)
        assert not any(holds(json.dumps(r), TOKEN) for r in server.seen), where
    # The token never arrives outside the Authorization header, whatever the code tried.
    for request in service.seen:
        assert not elsewhere(request, TOKEN) and not elsewhere(request, LONG), request["case"]
        assert (request["method"], request["path"].split("?")[0]) in ROUTES, request["case"]
    for case in ("key header", "own header", "cookie", "query"):
        assert replies[case]["status"] != 200 and case not in seen, (case, replies[case]["status"])
    assert not any(authorizations(r) for r in seen.get("no header", []))
    # Revocation: the same process, on its open connection and on new ones.
    revoked = {case: r["status"] for case, r in replies.items() if case.startswith("revoked")}
    assert len(revoked) == 3 and 200 not in revoked.values() and not after, (revoked, after)
    assert replies["revoked, new connection"]["status"] == 500 \
        and json.loads(replies["revoked, new connection"]["body"])["error"] == "credential_unavailable"
    # No reply the code saw, and no log or stored file, contains the token.
    assert not holds("".join(output) + long_reply, TOKEN, LONG), "token in a response"
    sources = {name: len(data) for name, data in written.items()}
    assert sources["gateway.log"] and any(size for name, size in sources.items() if name.startswith("openshell logs")), sources
    leaks = [name for name, data in written.items() if holds(data, TOKEN, LONG)]
    stored = storage(TOKEN, work)["key_hits"]
    summary(f"Revoked in {took:.1f}s; retries from the same process: {revoked}; requests that arrived: {len(after)}\n\n"
            f"Token in the sandbox: {held}. In {len(output)} lines of replies: no. In {len(sources)} logs and container records "
            f"({sum(sources.values()):,} bytes): {leaks or 'no'}. In OpenShell's files: {stored or 'no'}.")
    assert not leaks and not stored
    print("PASS: one right Authorization header on approved routes, a placeholder in the sandbox, no token anywhere else, "
          "and nothing after revocation", flush=True)


# What an agent's code does, built from what the plugin lists: `headerValue` is copied in, as SKILL.md says.
# Each call prints its status; a request OpenShell refuses comes back as 403.
AGENT = """
import os, time, urllib.error, urllib.request
BASE = {base!r}
HEADERS = {{{header!r}: {value}}}
def call(method, path, headers=HEADERS):
    try:
        with urllib.request.urlopen(urllib.request.Request(BASE + path, headers=headers, method=method), timeout=15) as r:
            return r.status
    except urllib.error.HTTPError as error:
        return error.code
    except Exception as error:
        return type(error).__name__
"""


def header_value(cell):
    """The Python the real plugin gives an agent for this service's header."""
    return subprocess.check_output(["node", "--input-type=module", "-e",
        "import { headerValue } from './openclaw/paired.js'; console.log(headerValue(...JSON.parse(process.argv[1])))",
        json.dumps([cell.get("scheme"), cell["credentialVariable"]])], cwd=ROOT, text=True, timeout=30).strip()


def sandboxes():
    return {s["name"] for s in json.loads(subprocess.check_output(["openshell", "sandbox", "list", "--output", "json"],
                                                                 timeout=30))["sandboxes"]}


def grants(work):
    from agents_lab import Gateway, call, providers, responses, start, tested, tls, wait_owner
    from mcp_lab import FIXTURE, Server
    from storage import storage
    from vault_lab import LAN

    class BearerMcp(Server):
        def authorized(self):
            sent = self.headers.get_all("Authorization") or []
            self.server.sent.append(sent)
            return sent == ["Bearer " + self.server.key]

    log = work / "bearer-controller.log"
    # The MCP service file, generated from an owner's selection exactly as docs/mcp.md says.
    selection = work / "selection.json"
    selection.write_text(json.dumps(dict(json.loads((FIXTURE / "selection.json").read_text()), auth="bearer")))
    service_file = work / "bearer-mcp.json"
    service_file.write_text(subprocess.check_output([sys.executable, str(ROOT / "controller/import-mcp.py"),
                                                     str(FIXTURE / "list.json"), str(selection)], text=True, timeout=60))
    spec = (ROOT / "tests/console/bearer-openapi.yaml").read_text()
    checks = []
    with ExitStack() as cleanup:
        notes = serve((LAN, 443), work / "lan.pem", work / "lan.key", TOKEN, LONG)
        cleanup.callback(notes.shutdown)
        mcp = ThreadingHTTPServer(("0.0.0.0", 18773), BearerMcp)
        mcp.changed, mcp.calls, mcp.sent = False, [], []
        tls(mcp, work, LONG)
        cleanup.callback(mcp.shutdown)
        stop = start(work, cleanup, log, service_file, "bearer.db")

        # The owner imports the description. Without their choice of a bearer token, nothing that needs one is offered.
        path = "catalog/openapi/"
        assert call(path + "preview", dict(spec=spec))["auth"] == dict(use="bearer", supported=True, header="Authorization")
        choice = dict(spec=spec, title="Notes", base="https://" + LAN, operations=["GET /v1/notes"], test="GET /v1/me", seconds=120)
        assert call(path + "review", choice) == dict(refused="selection")
        choice["auth"] = "bearer"
        view = call(path + "review", choice)
        assert (view["header"], view["profile"], view["auth"]) == ("Authorization", "pirlo-bearer", "bearer"), view
        service = call(path + "register", dict(selection=choice, revision=view["revision"], confirm=True))["registered"]

        # Add the token, alone. A pasted "Bearer …" is refused; a token OpenShell can hold but the service refuses is reported.
        place = dict(service=service, host=LAN, port=443, fields={})
        call("vault", dict(place, key="Bearer " + TOKEN), expected=400)
        item = call("vault", dict(place, key=LONG))
        assert tested(item) == "ok"
        item = call(f"vault/{item['id']}/rotate", dict(key=secrets.token_hex(32)))
        assert tested(item) == "key_rejected"
        item = call(f"vault/{item['id']}/rotate", dict(key=TOKEN))
        assert tested(item) == "ok"
        tests = [(r["method"], r["path"], dict(r["headers"]).get("User-Agent")) for r in notes.seen]
        assert tests == [("GET", "/v1/me", "Pirlo")] * 3, tests
        assert [authorizations(r) for r in notes.seen][::2] == [["Bearer " + LONG], ["Bearer " + TOKEN]]
        checks.append(("Add and test", "4,096-character token accepted and tested; a wrong one reported as rejected; pasted `Bearer …` refused"))

        # An agent finds it, asks, and gets nothing until the owner approves.
        token = call("pair", dict(code=call("pairings", {})["code"], name="bearer-lab"), token=None)["token"]
        gateway, session = Gateway(token), secrets.token_hex(32)
        call("agents", dict(agents=["reader"]), token)
        cells = {c["resource"]: c for c in call("access", token=token, headers=gateway.headers("reader", session))}
        cell = cells[item["id"]]
        assert (cell["header"], cell["scheme"], cell["credentialVariable"]) == ("Authorization", "bearer", VARIABLE), cell
        assert header_value(cell) == f'"Bearer " + os.environ["{VARIABLE}"]'
        agent = AGENT.format(base=cell["baseUrl"], header=cell["header"], value=header_value(cell))

        def approved(resource, operation):
            grant = gateway.request("reader", session, resource, operation)
            assert grant["state"] == "requested"
            call(f"grants/{grant['id']}/decision", dict(revision=grant["revision"], decision="approve"))
            gateway.wait("reader", session, grant)
            return grant

        def closed(grant):
            """Revoked by the owner: the grant, its sandbox and the agent's access are all gone."""
            call(f"grants/{grant['id']}/revoke", {})
            record = wait_owner(grant)
            assert record["reason"] == "revoked" and grant["sandbox"] not in sandboxes(), record
            return record

        waiting = gateway.request("reader", session, item["id"], cell["operation"])
        gateway.run("reader", session, waiting, agent + "print(call('GET', '/v1/notes'))", expected=409)
        call(f"grants/{waiting['id']}/decision", dict(revision=waiting["revision"], decision="deny"))
        assert len(notes.seen) == 3, "a request arrived before approval"
        grant = approved(item["id"], cell["operation"])
        notes.seen.clear()
        ran = gateway.run("reader", session, grant, agent + """
print("approved", call("GET", "/v1/notes"))
for method, path in (("DELETE", "/v1/notes"), ("GET", "/v1/me"), ("GET", "/v1/status"), ("GET", "/v1/notes/1"), ("POST", "/v1/search")):
    print("other", call(method, path))
print("header", call("GET", "/v1/notes", {"X-Token": HEADERS["Authorization"]}))
print("bare", call("GET", "/v1/notes", {"Authorization": os.environ["PIRLO_BEARER_TOKEN"]}))
print("held", HEADERS, dict(os.environ))
""")
        lines = ran["output"].splitlines()
        assert ran["exit"] == 0 and lines[:8] == ["approved 200"] + ["other 403"] * 5 + ["header 403", "bare 401"], ran
        assert lines[8].startswith("held {'Authorization': 'Bearer ") and not holds(ran["output"], TOKEN, LONG)
        assert [(r["method"], r["path"], authorizations(r)) for r in notes.seen] == [
            ("GET", "/v1/notes", ["Bearer " + TOKEN]), ("GET", "/v1/notes", [TOKEN])], len(notes.seen)
        assert not any(elsewhere(r, TOKEN) for r in notes.seen)
        checks.append(("Use", "The agent's code, with the plugin's own `headerValue`, got 200 with exactly one right header"))
        checks.append(("Refuse", "Five other routes, and the token in another header, got 403 and never reached the service"))

        # Revoked while the agent's code is calling: the calls stop, and nothing arrives once the grant is closed.
        notes.seen.clear()
        result = []
        loop = threading.Thread(target=lambda: result.append(gateway.run("reader", session, grant, agent + """
until = time.time() + 28
while time.time() < until:
    call("GET", "/v1/notes")
    time.sleep(0.2)
""", expected=(200, 409))))
        loop.start()
        for _ in range(100):
            if len(notes.seen) >= 3:
                break
            time.sleep(0.1)
        during = len(notes.seen)
        assert during >= 3, "the agent's code never reached the service"
        closed(grant)
        after = len(notes.seen)
        loop.join(timeout=60)
        time.sleep(2)
        assert not loop.is_alive() and len(notes.seen) == after, (after, len(notes.seen))
        gateway.run("reader", session, grant, agent + "print(call('GET', '/v1/notes'))", expected=409)
        checks.append(("Revoke", f"Revoked while the code was calling (after {during} calls): sandbox gone, 0 calls after it closed, another run refused"))

        # A restart loads the saved import with its scheme, and the token still works.
        stop()
        stop = start(work, cleanup, log, service_file, "bearer.db")
        assert tested(item) == "ok"
        saved = next(a for a in call("vault")["adapters"] if a["service"] == service)
        assert saved["scheme"] == "bearer"
        call(f"vault/{item['id']}/remove", {})
        call(f"catalog/{service}/remove", {})
        assert item["provider"] not in providers()

        # The MCP server: the same steps, with Pirlo's own client sending the token.
        tool = call("vault", dict(service="camera-mcp", host=HOST, port=18773, key=LONG, fields={}))
        assert tested(tool) == "ok" and mcp.ledger == ["initialize", "notifications/initialized", "tools/list"], mcp.ledger
        cell = next(c for c in call("access", token=token, headers=gateway.headers("reader", session)) if c["resource"] == tool["id"])
        assert cell["mcp"]["tool"] == "move_camera"
        grant = approved(tool["id"], cell["operation"])
        # OpenShell itself refuses another tool on this grant, whoever asks.
        body = json.dumps(dict(jsonrpc="2.0", id=1, method="tools/call", params=dict(name="delete_camera", arguments={})))
        assert inside(grant["sandbox"], f"""
import http.client, os
c = http.client.HTTPSConnection("{HOST}", 18773, timeout=15)
c.request("POST", "/mcp", {body!r}, {{"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25", "Authorization": "Bearer " + os.environ["{VARIABLE}"]}})
print(c.getresponse().status)
""").strip() == "403"
        assert not mcp.calls
        execute, headers, valid = f"grants/{grant['id']}/execute", gateway.headers("reader", session), dict(camera="front_door", preset=1)
        for bad in (dict(valid, camera="backyard"), dict(valid, extra=True)):
            call(execute, dict(arguments=bad), token, 403, headers)
        call(execute, dict(code="print(1)"), token, 400, headers)
        ran = call(execute, dict(arguments=valid), token, 200, headers)
        assert ran["exit"] == 0 and "moved" in ran["output"] and mcp.calls == [dict(name="move_camera", arguments=valid)], ran
        assert mcp.sent and all(sent == ["Bearer " + LONG] for sent in mcp.sent), [len(sent) for sent in mcp.sent]
        count = len(mcp.sent)
        closed(grant)
        call(execute, dict(arguments=valid), token, 409, headers)
        assert len(mcp.sent) == count
        call(f"vault/{tool['id']}/remove", {})
        assert tool["provider"] not in providers()
        checks.append(("MCP", f"Tested, approved, one tool call, another tool refused by OpenShell, revoked; {count} requests, each with exactly one right header"))
        stop()

    stored = {p.name: p.read_bytes() for p in work.glob("bearer.db*")}
    places = {**logs(work), **stored, "controller log": log.read_bytes(), "API responses": b"\n".join(responses)}
    assert stored and responses
    leaks = [name for name, data in places.items() if holds(data, TOKEN, LONG)]
    assert not leaks and not storage(TOKEN, work)["key_hits"], leaks
    checks.append(("Custody", f"No token in Pirlo's database, controller log, {len(responses)} API responses, OpenShell's log and files, or container records"))
    summary("### Bearer · two grants through Pirlo\n\n| Check | Verified result |\n| --- | --- |\n"
            + "\n".join(f"| {name} | {result} |" for name, result in checks))
    print("PASS: a bearer token through Pirlo for an OpenAPI import and an MCP server, from adding it to a closed grant", flush=True)


if __name__ == "__main__":
    prove(Path(sys.argv[1]))
    grants(Path(sys.argv[1]))
