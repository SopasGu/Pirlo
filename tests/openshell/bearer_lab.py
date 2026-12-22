"""Bearer tokens against live OpenShell 0.1.12, with a synthetic token and a stand-in service.

prove() uses OpenShell alone, before any Pirlo code: where the token goes, where it never goes, what
the sandbox and the logs hold, and what the same process can do after revocation.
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


if __name__ == "__main__":
    prove(Path(sys.argv[1]))
