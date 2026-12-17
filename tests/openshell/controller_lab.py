"""Drive the loopback API. Only this trusted harness can launch worker code."""
import json
import os
import secrets
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

OWNER = secrets.token_hex(32)
CLIENT = secrets.token_hex(32)


def api(path, payload=None, token=CLIENT, expected=200, session=None):
    if os.getenv("PIRLO_VM") and token == OWNER:
        from identity import owner_api
        return owner_api(path, payload, expected)
    request = Request("http://127.0.0.1:18767/v1/" + path,
                      data=json.dumps(payload).encode() if payload is not None else None,
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    if session:
        request.add_header("X-Pirlo-Session", session)
    try:
        response = urlopen(request, timeout=5)
    except HTTPError as error:
        response = error
    with response:
        allowed = expected if isinstance(expected, tuple) else (expected,)
        assert response.status in allowed, (path, response.status, expected)
        return json.load(response)


def stop(process):
    if process.poll() is None:
        process.kill()
        process.wait(timeout=10)


def start(work, cleanup, **workers):
    env = dict(os.environ, PIRLO_DB=str(work / "grants.db"),
               PIRLO_OWNER_TOKEN=OWNER, PIRLO_CLIENT_TOKEN=CLIENT, **workers)
    if os.getenv("PIRLO_VM"):
        del env["PIRLO_OWNER_TOKEN"]
    process = subprocess.Popen(["node", "../../controller/server.ts"], env=env)
    cleanup.callback(stop, process)
    for _ in range(240):
        assert process.poll() is None, "Controller exited during startup"
        try:
            api("operations")
            return process
        except URLError:
            time.sleep(0.25)
    raise TimeoutError("Controller did not become ready")


def wait(grant, state, token=CLIENT):
    for _ in range(300):
        record = api("grants/" + grant["id"], token=token)
        if record["state"] == state:
            print(grant["asserted"]["task"], state, record.get("reason", ""))
            return record
        assert record["state"] not in ("cleanup_unconfirmed", "closed", "denied"), record
        time.sleep(0.25)
    raise TimeoutError(record)


def approve(task, operation, seconds):
    data = dict(task=task, agent="worker", purpose="Synthetic lab", operation=operation, seconds=300)
    grant = api("grants", data)
    assert api("grants", data) == grant
    path = "grants/" + grant["id"] + "/decision"
    decision = dict(revision=grant["revision"], decision="approve", seconds=seconds)
    api(path, decision, expected=403)
    api(path, dict(decision, revision="stale"), OWNER, 409)
    approved = api(path, decision, OWNER)
    assert approved["state"] == "approved"
    api(path, dict(decision, seconds=300), OWNER, 409)
    return wait(grant, "active")


def assert_removed(*grants):
    raw = subprocess.check_output(["openshell", "sandbox", "list", "--output", "json"], timeout=15)
    inventory = json.loads(raw)
    assert not inventory["next_page_token"]
    names = {box["name"] for box in inventory["sandboxes"]}
    assert names.isdisjoint(grant["sandbox"] for grant in grants)


def deny_once():
    grant = api("grants", dict(task="deny", agent="worker", purpose="Test denial",
                               operation="front", seconds=60))
    path = "grants/" + grant["id"] + "/decision"

    def submit(_):
        result = api(path, dict(revision=grant["revision"], decision="deny"), OWNER, (200, 409))
        return "conflict" if result.get("error") == 409 else result["state"]

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(submit, range(2))) == ["conflict", "denied"]
    api(path, dict(revision=grant["revision"], decision="approve"), OWNER, 409)
    assert_removed(grant)


def exercise(work, server, worker, status, front):
    print("Testing Pirlo controller against live OpenShell")
    with ExitStack() as cleanup:
        controller = start(work, cleanup)
        api("grants", token="invalid", expected=401)
        api("grants", {"sandbox": "other"}, expected=400)
        api("activity", expected=404)
        deny_once()

        def launch(grant, role):
            assert api("grants/" + grant["id"]) == grant
            command = worker(role)
            command[command.index("-n") + 1] = grant["sandbox"]
            return command

        monitor = approve("monitor", "status", 240)
        camera = approve("door", "front", 120)
        subprocess.run(launch(monitor, "status"), check=True, timeout=20)
        subprocess.run(launch(camera, "front-once"), check=True, timeout=20)
        api("grants/" + camera["id"] + "/revoke", {}, OWNER)
        assert wait(camera, "closed")["reason"] == "revoked"
        assert_removed(camera)
        subprocess.run(launch(monitor, "status"), check=True, timeout=20)
        assert server.ledger == [(route, True) for route in status + front + status]
        print("PASS: independent owner approval, narrowing, cross-use denial and revocation")

        short = approve("outage", "status", 35)
        assert short["sandbox"] != camera["sandbox"]
        retry = subprocess.Popen(launch(short, "outage"))
        cleanup.callback(stop, retry)
        for _ in range(100):
            if len(server.ledger) == 5:
                break
            time.sleep(0.1)
        assert len(server.ledger) == 5 and time.time() < short["deadline"] / 1000
        stop(controller)
        expiry = short["deadline"] / 1000
        time.sleep(max(0, expiry - time.time() + 2))
        subprocess.run(["openshell", "sandbox", "exec", "-n", short["sandbox"], "--",
                        "touch", "/tmp/retry"], check=True, timeout=10)
        assert retry.wait(timeout=10) == 0
        assert server.ledger[-1] == (status[0], True) and len(server.ledger) == 6
        exposure = server.last_request_at - expiry
        assert exposure >= 2
        print(f"Outage retry authenticated {exposure:.2f}s after expiry")
        controller = start(work, cleanup)
        closed = wait(short, "closed")
        assert closed["reason"] == "expired"
        assert api("grants/" + monitor["id"]) == monitor
        history = api("activity", token=OWNER)
        elapsed = next(row["at"] for row in history if row["grant_id"] == short["id"]
                       and row["state"] == "closed") / 1000 - expiry
        drift = approve("drift", "status", 120)
        stop(controller)
        # Simulate an operator changing a running sandbox while Pirlo is down.
        changed = drift["scope"]["policy"]
        rules = changed["network_policies"]["camera"]["endpoints"][0]["rules"]
        rules.append({"allow": {"method": "GET", "path": rules[0]["allow"]["path"] + "/demo/snapshot"}})
        path = work / "changed.yaml"
        path.write_text(json.dumps(changed))
        subprocess.run(["openshell", "policy", "set", drift["sandbox"], "--policy", path, "--wait"],
                       check=True, timeout=45)
        start(work, cleanup)
        assert wait(drift, "closed")["reason"] == "verification_failed"
        print("PASS: changed policy rejected on restart")
        subprocess.run(launch(monitor, "status"), check=True, timeout=20)
        api("grants/" + monitor["id"] + "/release", {})
        assert wait(monitor, "closed")["reason"] == "released"
        assert_removed(monitor, short, camera, drift)
        assert server.ledger == [(route, True) for route in status + front + status * 4]
        assert server.settings_writes == 1
        history = api("activity", token=OWNER)
        assert all(token not in json.dumps(history) for token in (OWNER, CLIENT))
        for grant in (monitor, camera, short):
            states = [row["state"] for row in history if row["grant_id"] == grant["id"]]
            assert states == ["requested", "approved", "provisioning", "active", "closing", "closed"], states
        print(f"PASS: cleanup confirmed {elapsed:.2f}s past deadline, two restarts preserved sibling grant")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
            report.write("### Pirlo controller · live OpenShell\n\n"
                         "Owner approval, concurrent denial, narrowing, isolation, revoke, release, policy drift and two restarts passed. "
                         f"With Pirlo stopped, a worker authenticated {exposure:.2f}s past expiry. "
                         f"Recovery confirmed deletion {elapsed:.2f}s past expiry. "
                         "These times describe this trial, not a guaranteed cutoff.\n\n")
