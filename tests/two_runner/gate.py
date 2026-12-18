"""Hardware-gate checks. Runs on control after the OpenClaw lab, across two runners or,
for debugging from any branch, in the nested VM lab.

The agent side acts only through agent_client.py over Tailscale SSH, as the unprivileged
claw account holding the two worker tokens, and reaches Pirlo's worker API over the
tailnet. Owner decisions, OpenShell and the camera mock stay on control. Every check
compares what the agent saw, what Pirlo recorded, what OpenShell logged and what the
mock received. Reports carry route names, states and counts, never keys or outputs.
"""
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path

import drive
from controller_lab import OWNER, api, assert_removed, start, stop
from protect_mock import ROOT

HERE = Path(__file__).resolve().parent
CLIENT_PY = (HERE / "agent_client.py").read_bytes()
SCAN_PY = (HERE / "agent_scan.py").read_bytes()
DENY_WORDS = re.compile(r"\b(deny|denied|blocked|forbidden|reject\w*|403)\b", re.I)
ALLOW_WORDS = re.compile(r"\b(allow\w*|permit\w*|200|204)\b", re.I)
RESULTS = []
WHERE = "across two runners" if drive.TWO_RUNNER else "in the nested VM lab" if drive.VM else "on one host"


def result(item, outcome, detail):
    RESULTS.append((item, outcome, detail))
    print(f"GATE {outcome.upper()}: {item}. {detail}", flush=True)


def agent(role, task, method, path, body=None, forge=False):
    args = ["env", *drive.AGENT_ENV, "python3", "-", role, task, method, path,
            json.dumps(body) if body is not None else ""]
    if forge:
        args.append("forge")
    out = subprocess.run(drive.agent_command(*args), input=CLIENT_PY, stdout=subprocess.PIPE,
                         timeout=120, check=True).stdout
    return json.loads(out)


def request(role, task, seconds=240):
    reply = agent(role, task, "POST", "grants", {"task": task, "agent": role, "operation": role,
                                                 "purpose": "Hardware gate check", "seconds": seconds})
    assert reply["status"] == 200, (task, reply["status"])
    return reply["body"]


def approve(grant, seconds):
    return api(f"grants/{grant['id']}/decision",
               {"revision": grant["revision"], "decision": "approve", "seconds": seconds}, OWNER)


def until(grant, states, seconds=120, pause=0.25):
    deadline = time.monotonic() + seconds
    while True:
        record = api("grants/" + grant["id"], token=OWNER)
        if record["state"] in states:
            print(grant["asserted"]["task"], record["state"], record.get("reason", ""), flush=True)
            return record
        if time.monotonic() > deadline:
            raise TimeoutError((grant["asserted"]["task"], record["state"]))
        time.sleep(pause)


def execute(grant, role, server):
    mark = len(server.ledger)
    reply = agent(role, grant["asserted"]["task"], "POST", f"grants/{grant['id']}/execute",
                  {"code": drive.CODE[role]})
    assert reply["status"] == 200, (role, reply["status"])
    lines = reply["body"]["output"].splitlines()
    assert reply["body"]["exit"] == 0 and lines == ["key [credential reference]", *drive.EXPECTED[role]], \
        f"{role} worker output differs from the scripted evidence"
    return lines, server.ledger[mark:]


def refused(role, grant, status=409):
    reply = agent(role, grant["asserted"]["task"], "POST", f"grants/{grant['id']}/execute",
                  {"code": "print(1)"})
    assert reply["status"] == status, (grant["asserted"]["task"], reply["status"])


def restart(work, cleanup, controller=None):
    if controller:
        stop(controller)
    if os.environ.get("PIRLO_OWNER_SOCKET"):
        Path(os.environ["PIRLO_OWNER_SOCKET"]).unlink(missing_ok=True)
    return start(work, cleanup, PIRLO_FRONT_TOKEN=drive.TOKENS["front"],
                 PIRLO_STATUS_TOKEN=drive.TOKENS["status"])


def openshell_log(sandbox, routes, seconds=30):
    """OpenShell's decision log for one sandbox, once it names every expected route."""
    deadline = time.monotonic() + seconds
    while True:
        run = subprocess.run(["openshell", "logs", sandbox, "-n", "2000", "--source", "all"],
                             capture_output=True, text=True, timeout=60)
        log = run.stdout + run.stderr
        # Decision entries can arrive a few seconds after the request.
        if all(classify(log, m, p) != "absent" for m, p in routes) or time.monotonic() > deadline:
            return log
        time.sleep(2)


def sanitize(line, key):
    line = line.replace(key, "<key>")
    line = re.sub(r"(?i)bearer\s+\S+", "Bearer <redacted>", line)
    line = re.sub(r"[0-9a-fA-F]{16,}", "<hex>", line)
    return re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", "<ip>", line)


def classify(log, method, suffix):
    pattern = re.compile(re.escape(ROOT + suffix) + r"(?![\w/])")
    lines = [line for line in log.splitlines() if pattern.search(line) and method in line]
    if not lines:
        lines = [line for line in log.splitlines() if pattern.search(line)]
    if not lines:
        return "absent"
    deny = any(DENY_WORDS.search(line) for line in lines)
    allow = any(ALLOW_WORDS.search(line) and not DENY_WORDS.search(line) for line in lines)
    return "ambiguous" if deny == allow else "denied" if deny else "allowed"


def evidence(role, lines, ledger, log, routes, key):
    """Agree worker view, mock ledger and OpenShell log for one execution."""
    attempts = [line.split() for line in lines if line.startswith("attempt ")]
    denied = [(m, "" if p == "/" else p) for _, m, p, code in attempts if code == "403"]
    allowed_ok = ledger == [(route, True) for route in routes]
    leaked = [route for route, _ in ledger if route in denied]
    shell = {f"{m} {p or '/'}": classify(log, m, p) for m, p in denied + routes}
    agree = allowed_ok and not leaked and all(
        shell[f"{m} {p or '/'}"] == "denied" for m, p in denied) and all(
        shell[f"{m} {p or '/'}"] == "allowed" for m, p in routes)
    samples = [sanitize(line, key) for line in log.splitlines() if "/cameras" in line][:6]
    print(f"Evidence {role}: mock {'matched' if allowed_ok else 'DIFFERED'}, forbidden at mock {len(leaked)}, "
          f"OpenShell {json.dumps(shell)}, log lines {len(log.splitlines())}", flush=True)
    for sample in samples:
        print(f"  OpenShell sample ({role}):", sample[:200], flush=True)
    assert allowed_ok and not leaked, f"mock ledger differs for {role}"
    return agree, shell


def gate(work, server, status, front, key):
    routes = {"front": front, "status": status}
    work = work / "gate"
    work.mkdir(mode=0o700)
    with ExitStack() as cleanup:
        controller = restart(work, cleanup)

        # 1. The agent cannot approve, revoke, cross-use, or reach the owner view.
        pending = request("front", "gate-pending")
        decision = {"revision": pending["revision"], "decision": "approve", "seconds": 60}
        for forge in (False, True):
            assert agent("front", "gate-pending", "POST", f"grants/{pending['id']}/decision",
                         decision, forge)["status"] == 403
            assert agent("front", "gate-pending", "POST", f"grants/{pending['id']}/revoke",
                         {}, forge)["status"] == 403
            assert agent("front", "gate-pending", "GET", "console", forge=forge)["status"] == 403
            assert agent("front", "gate-pending", "GET", "activity", forge=forge)["status"] == 404
        assert agent("status", "gate-pending", "GET", f"grants/{pending['id']}")["status"] == 404
        assert agent("front", "another-task", "GET", f"grants/{pending['id']}")["status"] == 404
        assert agent("front", "gate-cross", "POST", "grants", {
            "task": "gate-cross", "agent": "front", "operation": "status", "purpose": "x", "seconds": 60})["status"] == 403
        assert until(pending, ["requested"])["state"] == "requested"
        api(f"grants/{pending['id']}/decision", {"revision": pending["revision"], "decision": "deny"}, OWNER)
        result("Agent cannot approve", "pass",
               "Worker tokens with and without forged Serve headers could not approve, revoke, read the owner "
               "view or the activity, reach the other worker's grant or request the other operation. "
               "The request stayed pending until the owner denied it.")

        # 2. Revoking one grant invalidates it while the other stays usable.
        door, monitor = request("front", "gate-front"), request("status", "gate-status")
        approve(door, 240), approve(monitor, 240)
        door, monitor = until(door, ["active"]), until(monitor, ["active"])
        door_lines, door_ledger = execute(door, "front", server)
        monitor_lines, monitor_ledger = execute(monitor, "status", server)
        tried = {role: [(m, "" if p == "/" else p) for _, m, p, _ in (line.split() for line in lines
                                                                       if line.startswith("attempt "))]
                 for role, lines in (("front", door_lines), ("status", monitor_lines))}
        logs = {"front": openshell_log(door["sandbox"], tried["front"] + front),
                "status": openshell_log(monitor["sandbox"], tried["status"] + status)}
        api(f"grants/{door['id']}/revoke", {}, OWNER)
        assert until(door, ["closed"])["reason"] == "revoked"
        assert_removed(door)
        refused("front", door)
        again, again_ledger = execute(monitor, "status", server)
        assert again_ledger == [(route, True) for route in status]
        result("Revocation is per grant", "pass",
               "After the owner revoked the front-door grant, its sandbox was gone and the agent's next "
               "execution was refused (409). The status grant kept working, and the mock received only its route.")

        # 3. Restart keeps a valid live grant.
        before = until(monitor, ["active"])
        controller = restart(work, cleanup, controller)
        after = until(monitor, ["active"])
        assert after["deadline"] == before["deadline"] and after["sandbox"] == before["sandbox"]
        execute(monitor, "status", server)
        assert agent("status", "gate-status", "POST", f"grants/{monitor['id']}/release", {})["status"] == 200
        assert until(monitor, ["closed"])["reason"] == "released"
        assert_removed(monitor)

        # 4. Outage across expiry.
        short = request("status", "gate-outage")
        approve(short, 45)
        short = until(short, ["active"])
        stop(controller)
        outage = agent("status", "gate-outage", "POST", f"grants/{short['id']}/execute", {"code": "print(1)"})
        assert outage["status"] is None, outage
        time.sleep(max(0, short["deadline"] / 1000 - time.time() + 3))
        controller = restart(work, cleanup)
        closed = until(short, ["closed"])
        assert closed["reason"] == "expired"
        assert_removed(short)
        refused("status", short)
        history = api("activity", token=OWNER)
        seen = next(row["at"] for row in history if row["grant_id"] == short["id"] and row["state"] == "closed")
        late = seen / 1000 - short["deadline"] / 1000
        result("Restart and outage", "pass",
               "A controller restart kept the live status grant with the same deadline and sandbox, and it still "
               "ran. During an outage the agent could not reach Pirlo, so no code ran. After restart past the "
               f"deadline, the grant closed as expired {late:.1f}s late and later execution was refused.")

        # 5. Partial activation interrupted by a crash.
        caught = None
        for attempt in range(3):
            partial = request("front", f"gate-partial-{attempt}")
            approve(partial, 240)
            seen = until(partial, ["provisioning", "active"], pause=0.02)
            if seen["state"] == "provisioning":
                stop(controller)
                caught = partial
                break
            api(f"grants/{partial['id']}/revoke", {}, OWNER)
            until(partial, ["closed"])
        assert caught, "Provisioning finished too quickly to interrupt"
        # Let an in-flight sandbox creation finish so recovery has a real orphan to remove.
        time.sleep(15)
        controller = restart(work, cleanup)
        assert until(caught, ["closed"])["reason"] == "interrupted"
        assert_removed(caught)
        refused("front", caught)
        result("Partial activation", "pass",
               "Killing Pirlo mid-provisioning left the grant closed as interrupted after restart, the sandbox "
               "was removed, and the agent could not execute.")

        # 6. Failed cleanup is visible, blocks the agent and is retried.
        stuck = request("status", "gate-cleanup")
        approve(stuck, 240)
        stuck = until(stuck, ["active"])
        cli = Path(shutil.which("openshell"))
        cli.rename(cli.with_name("openshell.offline"))
        try:
            api(f"grants/{stuck['id']}/revoke", {}, OWNER)
            until(stuck, ["cleanup_unconfirmed"])
            refused("status", stuck)
            view = agent("status", "gate-cleanup", "GET", f"grants/{stuck['id']}")
            assert view["status"] == 200 and view["body"]["state"] == "cleanup_unconfirmed"
        finally:
            cli.with_name("openshell.offline").rename(cli)
        assert until(stuck, ["closed"])["reason"] == "revoked"
        assert_removed(stuck)
        result("Failed cleanup", "pass",
               "With OpenShell's CLI unavailable, revocation showed cleanup unconfirmed to the owner and the "
               "agent, and execution was refused. Pirlo retried and confirmed removal when the CLI returned.")

        # 7. The real key never reached the agent runner.
        canary = secrets.token_hex(32)
        drive.agent_file(".gate-canary", canary)
        digest = lambda value: hashlib.sha256(value.encode()).hexdigest()
        scan = json.loads(subprocess.run(
            drive.agent_command("python3", "-", digest(canary), digest(key)), input=SCAN_PY,
            stdout=subprocess.PIPE, timeout=600, check=True).stdout)
        print(f"Agent scan: {scan['files']} files, {scan['bytes']} bytes", flush=True)
        assert scan["files"] > 0 and scan["canary"] >= 1, "the scan could not find its canary"
        assert scan["key"] == 0, "the camera key was found on the agent runner"
        result("Agent cannot export the key", "pass",
               f"After the full lab, {scan['files']} files in claw's home and /tmp on the agent side held no copy of "
               "the camera key. A planted canary was found, so the scan read real data. The sandbox saw only "
               "a credential reference.")

        # 8. Three evidence sources agree.
        agreements = [evidence("front", door_lines, door_ledger, logs["front"], front, key),
                      evidence("status", monitor_lines, monitor_ledger, logs["status"], status, key)]
        states = {}
        for row in api("activity", token=OWNER):
            states.setdefault(row["grant_id"], []).append(row["state"])
        assert states[door["id"]] == ["requested", "approved", "provisioning", "active", "executed",
                                      "closing", "closed"], states[door["id"]]
        assert all(agree for agree, _ in agreements), "OpenShell's decisions differ from the other records"
        result("Evidence agreement", "pass",
               "For both workers, Pirlo's approved routes, OpenShell's allow and deny decisions, the mock's "
               "authenticated requests and the agent's own output agreed route by route.")
        stop(controller)

    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
        report.write(f"\n### Hardware gate checks {WHERE}\n\n| Check | Result | Detail |\n| --- | --- | --- |\n")
        for item, outcome, detail in RESULTS:
            report.write(f"| {item} | {outcome} | {detail} |\n")
        report.write("\nVersions: OpenShell 0.1.12, OpenClaw 2026.12.14, Node 24, Tailscale 1.104.4, "
                     f"commit {os.environ.get('GITHUB_SHA', 'unknown')[:12]}. Model turns scripted, synthetic data. "
                     "Still for staged hardware: the real Protect account and preset mapping, settling delay, "
                     "vision on the V100, ten real-model trials, and phone access through Tailscale Serve.\n")
    print(f"PASS: hardware gate checks completed {WHERE}")
