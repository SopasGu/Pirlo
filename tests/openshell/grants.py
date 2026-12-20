"""Exercise two independent policies against one synthetic OpenShell provider."""
import hashlib
import http.client
import json
import os
import posixpath
import re
import secrets
import ssl
import subprocess
import sys
import time
from urllib.parse import unquote
from controller_lab import exercise
from contextlib import ExitStack
from pathlib import Path

from protect_mock import FRONT_VIEW, ROOT, serve
from storage import readback, storage
FRONT = [("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]
STATUS = [("GET", "")]
OTHER_ROUTES = [("POST", "/demo/ptz/goto/0"), ("PATCH", "/demo")]
KEY = secrets.token_hex(32)
WORK = Path(sys.argv[1])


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
            role, hashlib.sha256(KEY.encode()).hexdigest(), hashlib.sha256(FRONT_VIEW).hexdigest()]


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


# A bare * also matches an empty segment (goto/ and goto/1/.. reached the service with the key in the first run),
# so "any value" is written ?*: one character, then any more, never a slash.
ANY = [("POST", "/demo/ptz/goto/?*"), ("GET", "/demo/snapshot")]
ANY_PRESET = re.compile(r"^/proxy/protect/integration/v1/cameras/demo/ptz/goto/[^/]+$")


def any_preset(server):
    """S2.5: a grant for every preset of one camera (POST .../goto/?*) opens one non-empty segment, nothing more."""
    with ExitStack() as cleanup:
        cli("sandbox", "create", "--name", "anypreset", "--from", os.environ["PIRLO_IMAGE"],
            "--policy", "probe.yaml", "--no-auto-providers", "--detach", "--", "sleep", "300")
        cleanup.callback(cli, "sandbox", "delete", "anypreset")
        apply_grant("anypreset", ANY)
        server.raw.clear()
        server.ledger.clear()
        output = subprocess.run(["openshell", "sandbox", "exec", "-n", "anypreset", "--no-login-shell", "--",
                                 "/usr/local/bin/python3.12", "-I", "-c", Path("tricks.py").read_text(), "any"],
                                check=True, timeout=180, text=True, stdout=subprocess.PIPE).stdout
    results = [json.loads(line) for line in output.splitlines() if line.startswith("{")]
    assert len(results) == 28, output
    arrived = list(server.raw)

    def inside(method, path):
        m, p = normalize(method, path)
        return (m == "POST" and ANY_PRESET.match(p)) or (m, p) == normalize("GET", ROOT + "/demo/snapshot")
    unsafe = [(m, p) for m, p, authenticated, _ in arrived if authenticated and not inside(m, p)]
    rows = []
    for result in results:
        seen = [(m, p, a) for m, p, a, n in arrived if n == str(result["number"])]
        reached = "; ".join(f"{'with' if a else 'without'} key as `{m} {p}`" for m, p, a in seen) or "no"
        rows.append(f"| {result['name']} | `{result['method']} {result['target'].replace('|', '%7C')}` | {result['status']} | {reached} |")
        print("S2.5", result["name"], result["status"], "reached upstream:", reached, flush=True)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
        report.write("### S2.5 path tricks · any-preset grant (`goto/?*`)\n\n"
                     "| Variant | Request | Sandbox saw | Reached upstream |\n| --- | --- | --- | --- |\n"
                     + "\n".join(rows) + f"\n\nAuthenticated arrivals outside one camera's presets: {len(unsafe)}\n\n")
    assert not unsafe, unsafe
    status = {r["name"]: r["status"] for r in results}
    # The wildcard must actually open other presets, and must not open another camera.
    assert status["any preset: preset 7"] == 204 and status["any preset: preset 0"] == 204, status
    assert status["any preset: another camera"] == 403, status
    assert status["any preset: two segments"] == 403, status
    assert status["any preset: empty segment"] == 403 and status["any preset: segment then dots to camera"] == 403, status
    server.slot = 1  # the next checks start from the front-door preset, as tricks() leaves it
    print("PASS: goto/?* opened every preset of one camera and no path outside it")


DRIFT = """
import hashlib, http.client, json, os, sys
front = sys.argv[1]
api = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=10)
headers = {"X-API-Key": os.environ["PROTECT_API_KEY"]}
seen = []
for method, path in [("GET", "/snapshot"), ("POST", "/ptz/goto/1"), ("GET", "/snapshot"), ("GET", "/snapshot"),
                     ("GET", "/snapshot"), ("POST", "/ptz/goto/1"), ("GET", "/snapshot")]:
    api.request(method, "/proxy/protect/integration/v1/cameras/demo" + path, headers=headers)
    response = api.getresponse()
    body = response.read()
    view = ("front" if hashlib.sha256(body).hexdigest() == front else "other") if method == "GET" else "-"
    seen.append([method, path, response.status, view])
print(json.dumps(seen))
"""


def sandbox_python(name, code, *args, timeout=120):
    result = subprocess.run(["openshell", "sandbox", "exec", "-n", name, "--no-login-shell", "--",
                             "/usr/local/bin/python3.12", "-I", "-c", code, *args],
                            check=True, timeout=timeout, text=True, stdout=subprocess.PIPE)
    return json.loads(result.stdout.strip().splitlines()[-1])


def summary(text):
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
        report.write(text + "\n")


def custody(server):
    """S1.1 storage, S1.2 read-back, S1.3 sandbox inspection and S2.8 repetition."""
    # S1.1: where the gateway and CLI keep state, and whether the key appears in it.
    stored = storage(KEY, WORK)
    for name, mode, size in stored["files"]:
        print("S1.1 file", name, mode, size, flush=True)
    print("S1.1 key-encryption-key candidates:", stored["kek_candidates"], flush=True)
    print("S1.1 tables:", stored["tables"], flush=True)
    print("S1.1 files containing the key:", stored["key_hits"] or "none", flush=True)
    rows = [f"| `{n}` | {m} | {s} |" for n, m, s in stored["files"]]
    summary("### S1.1 credential storage\n\n| File | Mode | Bytes |\n| --- | --- | --- |\n" + "\n".join(rows)
            + f"\n\nKey-encryption-key candidates: {stored['kek_candidates']}\n\n"
            + f"Database tables (rows): {stored['tables']}\n\n"
            + f"Files containing the key in any encoding: {stored['key_hits'] or 'none'}\n")

    # S1.2: read-back as the operator and with no client identity.
    back = readback(KEY, "camera")
    print("S1.2 TLS material:", back["tls_listing"], back["tls_selected"], flush=True)
    print("S1.2 reflection:", back["reflection"], "request fields:", back["request_fields"], flush=True)
    print("S1.2 request schemas:", back["schemas"], flush=True)
    for call, outcome in back["calls"].items():
        print("S1.2", call, outcome, flush=True)
    summary("### S1.2 read-back\n\n| Caller and call | Exit | Key returned | Detail |\n| --- | --- | --- | --- |\n"
            + "\n".join(f"| {c} | {o['exit']} | {', '.join(o['key_returned']) or 'no'} | "
                         f"{str(o.get('error') or o.get('response_fields') or '')[:120].replace('|', '/')} |"
                         for c, o in back["calls"].items()) + "\n")

    # S1.3 and S2.8 inside a sandbox holding the front-door grant.
    with ExitStack() as cleanup:
        cli("sandbox", "create", "--name", "custody", "--from", os.environ["PIRLO_IMAGE"],
            "--policy", "probe.yaml", "--no-auto-providers", "--detach", "--", "sleep", "900")
        cleanup.callback(cli, "sandbox", "delete", "custody")
        apply_grant("custody", FRONT)
        server.key_elsewhere.clear()
        report = sandbox_python("custody", Path("custody.py").read_text(),
                                KEY[:16], hashlib.sha256(KEY.encode()).hexdigest(), timeout=900)
        arrived_elsewhere = list(server.key_elsewhere)
        server.slot, server.snapshots, server.drift_after = 0, 0, 3
        drift = sandbox_python("custody", DRIFT, hashlib.sha256(FRONT_VIEW).hexdigest())
    processes = report["processes"]
    readable = [f"{p['pid']} {p.get('name')} uid {p.get('uid')}: {p.get('memory')}" for p in processes]
    for line in readable:
        print("S1.3 process", line, flush=True)
    print("S1.3 memory control:", report["memory_control"], flush=True)
    print("S1.3 environment names:", report["env"]["names"], flush=True)
    print("S1.3 files:", {k: v for k, v in report["files"].items()}, flush=True)
    print("S1.3 gateway reachability:", report["gateway"], flush=True)
    print("S1.3 reflection:", report["reflection"], "key arrived upstream outside X-API-Key:", arrived_elsewhere, flush=True)
    print("S2.8 sequence:", drift, flush=True)
    summary("### S1.3 inside a granted sandbox\n\n"
            + f"Memory scan control (canary in a child process): {report['memory_control']}\n\n"
            + "| Process | Memory |\n| --- | --- |\n"
            + "\n".join(f"| {p['pid']} {p.get('name')} (uid {p.get('uid')}) | {p.get('memory')} |" for p in processes)
            + f"\n\nFile roots (files read): {report['files']['roots']}. Unlisted: {report['files']['unlisted']}\n\n"
            + f"Files scanned: {report['files']['scanned']}, unreadable: {report['files']['unreadable']}, "
            + f"containing the key: {report['files']['key_hits'] or 'none'}, secret-shaped names: {report['files']['secret_shaped']}\n\n"
            + "| Gateway target | Outcome |\n| --- | --- |\n"
            + "\n".join(f"| {t} | {o} |" for t, o in report["gateway"].items())
            + "\n\n| Reflection attempt | Status | Key in response |\n| --- | --- | --- |\n"
            + "\n".join(f"| {n} | {o['status']} | {o['key_hits']} |" for n, o in report["reflection"].items())
            + f"\n\nKey arrived at the service outside `X-API-Key`: {arrived_elsewhere or 'never'}\n\n"
            + "### S2.8 repetition and view drift\n\n| Call | Status | View |\n| --- | --- | --- |\n"
            + "\n".join(f"| {m} {p} | {st} | {v} |" for m, p, st, v in drift) + "\n")

    # Decisions: these are the pass conditions.
    assert not stored["key_hits"], "S1.1: key found in gateway or CLI state"
    assert any(int(mode, 8) & 0o077 == 0 and own for _, mode, _, own in stored["kek_candidates"]), \
        "S1.1: no owner-only key-encryption key found"
    unauthenticated = {c: o for c, o in back["calls"].items() if c.startswith("no client identity")}
    assert all(o["exit"] != 0 and not o["key_returned"] for o in unauthenticated.values()), "S1.2: unauthenticated read"
    assert report["memory_control"]["canary_found"] or not any(
        str(p.get("memory", "")).startswith("read") for p in processes), "S1.3: memory scan control failed"
    assert report["env"]["key_hits"] == 0 and not any(p.get("key_hits") for p in processes), "S1.3: key in a process"
    assert report["files"]["scanned"] > 0, "S1.3: file scan read nothing, so it proves nothing"
    assert not report["files"]["key_hits"], "S1.3: key in a sandbox file"
    assert not any(o["key_hits"] for o in report["reflection"].values()), "S1.3: key reflected to the sandbox"
    assert not any(str(o).startswith("TLS established") for t, o in report["gateway"].items() if ":17670" in t), \
        "S1.3: gateway management API reachable from the sandbox"
    assert [row[2] for row in drift] == [200, 204, 200, 200, 200, 204, 200], drift
    assert [row[3] for row in drift if row[0] == "GET"] == ["other", "front", "front", "other", "front"], drift
    description = re.search(r"front:\n(?:.*\n)*?\s+description: (.*)", Path("../../services/protect-mock/operations.yaml").read_text())
    assert description and all(w in description.group(1) for w in ("repeatedly", "any order", "view can change")), description
    print("PASS: key absent from storage, unauthenticated read-back refused, sandbox holds only a placeholder, "
          "and the grant permits repeated calls and any current view")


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
    if os.getenv("GITHUB_ACTIONS") == "true":
        print("::add-mask::" + KEY)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(WORK / "server.pem", WORK / "server.key")
    server = serve(KEY, context=context)
    if os.getenv("PIRLO_AGENTS") == "1":
        # Paired agents create their providers through the Vault too.
        from mcp_lab import run as mcp
        mcp(WORK)
        from openapi_lab import run as openapi
        openapi(WORK)
        from agents_lab import run as agents
        agents(WORK, server, KEY, FRONT)
        server.shutdown()
        sys.exit(0)
    if os.getenv("PIRLO_VAULT") == "1":
        # The Vault creates the provider itself: skip the lab's direct setup.
        from vault_lab import run as vault
        vault(WORK, server, KEY, FRONT)
        server.shutdown()
        sys.exit(0)
    prepare(server)
    if os.getenv("PIRLO_TRIALS"):
        from trials import run as trials
        trials(WORK, server, KEY)
    elif os.getenv("PIRLO_OPENCLAW") == "1" and os.getenv("PIRLO_PAIRED") == "1":
        from paired_drive import run
        run(WORK, server, STATUS, FRONT)
    elif os.getenv("PIRLO_OPENCLAW") == "1":
        from drive import run
        run(WORK, server, STATUS, FRONT)
        if os.getenv("PIRLO_LAB") == "two-runner" or os.getenv("PIRLO_GATE") == "1":
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "two_runner"))
            from gate import gate
            gate(WORK, server, STATUS, FRONT, KEY)
    elif os.getenv("PIRLO_CONSOLE") == "1":
        subprocess.run(["node", "tests/console/live.cjs", str(WORK)],
                       cwd=Path(__file__).resolve().parents[2], timeout=240, check=True)
        assert server.ledger == [(route, True) for route in FRONT], server.ledger
        assert server.settings_writes == 1 and server.slot == 1
        print("PASS: receiver verified only the mobile-approved preset and JPEG read")
    else:
        verify(server)
        tricks(server)
        any_preset(server)
        custody(server)
        server.ledger.clear()
        server.slot = 0
        exercise(WORK, server, worker, STATUS, FRONT)
    server.shutdown()
