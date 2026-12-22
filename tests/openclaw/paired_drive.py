"""A real OpenClaw gateway with the Pirlo plugin in paired mode. Only model responses are scripted.

The plugin pairs itself with the owner's code, reports the configured agents and serves the same six
tools to each. The owner's rules decide: front is Automatic, status is Ask, patrol has nothing. The
status worker never releases its grant: ending its session must. Removing patrol from the config must
reach Pirlo through the plugin's service reload.
"""
import json
import os
import re
import secrets
import socket
import subprocess
import threading
import time
from collections import Counter
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import drive
from controller_lab import OWNER, api, assert_removed, start
from drive import CODE, EXPECTED, GATEWAY_TOKEN, HOME, PARENT_DENY, agent_command, agent_file, gateway_command
from drive import TOOLS as LAB_TOOLS

# Paired mode adds pirlo_run to the lab mode's tools.
TOOLS = [*LAB_TOOLS, "pirlo_run"]
WORKERS = ["front", "status", "patrol"]
SUMMARY = "PIRLO_PAIRED front:snapshot_received status:camera_connected patrol:nothing_allowed"
CAMERA = "service:camera"


def config(code, workers=WORKERS):
    # "pirlo" is the plugin id: OpenClaw expands it to every Pirlo tool, including ones added later.
    parent = {"id": "main", "default": True,
              "subagents": {"allowAgents": workers, "delegateToolsTo": workers},
              "tools": {"deny": ["pirlo", *PARENT_DENY]}}
    base = drive.config()
    base["plugins"]["entries"]["pirlo"] = {"enabled": True,
                                           "config": {"mode": "paired", "pairingCode": code, "gatewayName": "lab"}}
    base["agents"]["list"] = [parent, *({"id": w, "tools": {"allow": ["pirlo"]}} for w in workers)]
    return base


def respond(request, state):
    assert not any(secret in json.dumps(request) for secret in [OWNER, GATEWAY_TOKEN])
    messages = request["messages"]
    names = [tool["function"]["name"] for tool in request.get("tools", [])]
    prompt = json.dumps([m for m in messages if m["role"] == "user"])
    role = "main" if "sessions_spawn" in names else next(r for r in WORKERS if "WORKER_" + r in prompt)
    calls = [f["function"]["name"] for m in messages for f in m.get("tool_calls", [])]
    results = [m["content"] for m in messages if m["role"] == "tool"]
    print("Model turn", role, calls, str(results[-1])[:300] if results else "", flush=True)
    assert not set(names).intersection(["exec", "process", "write", "read", "bash", "gateway"])
    if role == "main":
        assert set(names) == {"sessions_spawn", "sessions_yield"}, names
        if state["replied"]:
            return "NO_REPLY"
        if all(part in prompt for part in ["RESULT_front snapshot_received", "RESULT_status camera_connected",
                                           "RESULT_patrol nothing_allowed"]):
            return SUMMARY
        if "sessions_spawn" not in calls:
            return [("sessions_spawn", {"agentId": w, "task": f"WORKER_{w} job", "mode": "run"}) for w in WORKERS]
        return [("sessions_yield", {})]
    # Every configured worker gets the same six tools: no role is built into the plugin.
    assert set(names) == set(TOOLS), names
    if not calls:
        return [(TOOLS[0], {})]
    listed = json.loads(results[0])
    if len(calls) == 1:
        if role == "patrol":
            assert listed["access"] == [] and "not allowed you anything" in listed["next"], listed
        else:
            [cell] = listed["access"]
            expected = {"front": ("front", "auto"), "status": ("status", "ask")}[role]
            assert (cell["operation"], cell["mode"]) == expected, cell
            assert cell["baseUrl"].startswith("https://host.openshell.internal") and cell["routes"], cell
        return [(TOOLS[1], {"purpose": f"Lab check by {role}"})]
    if role == "patrol":
        assert "Nothing you may request" in results[1], results[1]
        return "RESULT_patrol nothing_allowed"
    grant = re.search(r"[a-f0-9-]{36}", results[1])[0]
    if len(calls) == 2:
        assert '"active"' in results[1], results[1]
        return [(TOOLS[3], {"grantId": grant, "code": CODE[role]})]
    if len(calls) == 3:
        output = json.loads(results[-1])
        assert output["exit"] == 0 and output["output"].splitlines() == ["key [credential reference]", *EXPECTED[role]], output
        print("PASS:", role, "ran its own code under the owner's rule", flush=True)
        # The status worker leaves its grant open: the end of its session must release it.
        if role == "status":
            return "RESULT_status camera_connected"
        return [(TOOLS[4], {"grantId": grant})]
    assert "closing" in results[-1] or "closed" in results[-1], results[-1]
    return "RESULT_front snapshot_received"


class Model(drive.Model):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        try:
            with self.server.lock:
                reply = respond(request, self.server.state)
                if reply == SUMMARY:
                    self.server.state["replied"] = True
        except Exception as error:
            self.server.errors.append(error)
            self.send_error(400)
            raise
        drive.stream(self, reply)
        if reply == SUMMARY:
            print("Combined reply to parent session:", reply)
            self.server.combined.set()


def without(value, name):
    """The config with one agent taken out wherever its id appears: its entry and every list naming it."""
    if isinstance(value, dict):
        return {k: without(v, name) for k, v in value.items() if k != name and v != name
                and not (isinstance(v, dict) and v.get("id") == name)}
    if isinstance(value, list):
        return [without(v, name) for v in value if v != name and not (isinstance(v, dict) and v.get("id") == name)]
    return value


def owner_view():
    return api("agents", token=OWNER)


def wait_for(check, what, seconds=90):
    for _ in range(seconds * 2):
        value = check()
        if value:
            return value
        time.sleep(0.5)
    raise TimeoutError(what)


def run(work, server, status, front):
    assert not os.environ.get("PIRLO_VM"), "The paired OpenClaw lab runs on a single host"
    for secret in [OWNER, GATEWAY_TOKEN]:
        print("::add-mask::" + secret)
    with ExitStack() as cleanup:
        Path(os.environ["OPENSHELL_LOCAL_TLS_DIR"]).chmod(0o700)
        start(work, cleanup, PIRLO_PAIRED="1")
        # This lab checks Automatic, Ask and no access. With first requests on, patrol could ask for anything undecided.
        api("settings/first-ask", {"on": False}, OWNER)
        code = api("pairings", {}, OWNER)["code"]
        agent_file("lab.json", json.dumps(config(code)))
        with ThreadingHTTPServer(("127.0.0.1", 18890), Model) as model:
            model.errors, model.lock, model.combined = [], threading.Lock(), threading.Event()
            model.state = {"replied": False}
            threading.Thread(target=model.serve_forever, daemon=True).start()
            gateway = subprocess.Popen(gateway_command("gateway", "run"), cwd="/tmp")
            try:
                for _ in range(120):
                    assert gateway.poll() is None, "Gateway exited"
                    try:
                        with socket.create_connection(("127.0.0.1", 18789), timeout=1):
                            break
                    except OSError:
                        time.sleep(0.5)
                # The plugin's service paired with the code and reported the configured agents.
                view = wait_for(lambda: (v := owner_view()) and len(v["agents"]) == 4 and v, "agents reported")
                assert [g["name"] for g in view["gateways"]] == ["lab"]
                ids = {a["name"]: a["id"] for a in view["agents"]}
                assert set(ids) == {"main", *WORKERS}
                again = Request("http://127.0.0.1:18767/v1/pair", data=json.dumps({"code": code, "name": "again"}).encode(),
                                headers={"Content-Type": "application/json"})
                try:
                    urlopen(again, timeout=5)
                    raise AssertionError("a used pairing code worked twice")
                except HTTPError as error:
                    assert error.code == 403
                state = subprocess.run(agent_command("find", str(HOME), "-name", "pirlo-gateway.json", "-perm", "600"),
                                       text=True, stdout=subprocess.PIPE, check=True).stdout.split()
                assert len(state) == 1, "the gateway token file is missing or not private"
                print("PASS: the plugin paired once and reported its four configured agents")
                for agent, operation, extra in (("front", "front", {"mode": "auto", "hours": 1}),
                                                ("status", "status", {"mode": "ask"})):
                    api("rules", {"agent": ids[agent], "resource": CAMERA, "operation": operation, "seconds": 120,
                                  "revision": "", **extra}, OWNER)

                owner = threading.Thread(target=approve_status, args=(ids["status"], model), daemon=True)
                owner.start()
                result = subprocess.run(gateway_command("agent", "--agent", "main", "--message", "Check the cameras",
                                                        "--timeout", "160"), timeout=200, cwd="/tmp",
                                        text=True, stdout=subprocess.PIPE)
                print("Initial CLI exit", result.returncode, result.stdout[-300:])
                assert result.returncode in (0, 75)
                for _ in range(300):
                    if model.errors or model.combined.wait(0.5):
                        break
                assert not model.errors and model.combined.is_set()
                owner.join(timeout=5)
                assert not getattr(model, "owner_error", None), model.owner_error
                assert drive.parent_history().count(SUMMARY) == 1

                grants = api("grants", token=OWNER)
                assert Counter(g["asserted"]["agent"] for g in grants) == Counter(["front", "status"]), grants
                by_agent = {g["asserted"]["agent"]: g for g in grants}
                assert by_agent["front"]["policy"]["mode"] == "auto" and by_agent["status"]["policy"]["mode"] == "ask"
                # Front released with its tool; status was released when its session ended, before expiry.
                for agent in ("front", "status"):
                    closed = wait_for(lambda: (g := api("grants/" + by_agent[agent]["id"], token=OWNER))["state"] == "closed" and g,
                                      agent + " closed", 60)
                    assert closed["reason"] == "released", closed
                status_grant = api("grants/" + by_agent["status"]["id"], token=OWNER)
                closing = next(e for e in api("activity", token=OWNER)
                               if e["grant_id"] == status_grant["id"] and e["state"] == "closing")
                assert closing["at"] < status_grant["deadline"], "released by expiry, not by the session end"
                assert_removed(*grants)
                assert Counter(server.ledger) == Counter((route, True) for route in status + front)
                print("PASS: Automatic and Ask grants ran; the ended session released the grant its worker left open")

                # The config drops patrol: the plugin's service reloads and Pirlo removes the agent.
                # Edit the config as the gateway migrated it (agents.list becomes keyed agents.entries),
                # and replace the file in one step so the gateway's watcher never reads half of it.
                current = json.loads(subprocess.run(agent_command("cat", str(HOME / "lab.json")), text=True,
                                                    stdout=subprocess.PIPE, check=True).stdout)
                agent_file("lab.next", json.dumps(without(current, "patrol")))
                subprocess.run(agent_command("mv", str(HOME / "lab.next"), str(HOME / "lab.json")), check=True)
                wait_for(lambda: "patrol" not in {a["name"] for a in owner_view()["agents"]}, "patrol removed", 60)
                print("PASS: removing an agent from the OpenClaw config removed it from Pirlo")
            finally:
                gateway.terminate()
                gateway.wait(timeout=20)
                model.shutdown()
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
            report.write("### OpenClaw 2026.12.14 · Pirlo paired mode · OpenShell 0.1.12\n\n"
                         "The plugin paired with a single-use code and reported four configured agents. Under the "
                         "owner's rules, front was approved automatically, status waited for the owner after a review "
                         "link reached the parent, and patrol could request nothing. Both workers ran model-written "
                         "Python; OpenShell returned 403 outside their grants. Front released its grant; the end of "
                         "the status worker's session released the one it left open. Removing patrol from the config "
                         "removed it from Pirlo. Scripted model and synthetic data.\n")


def approve_status(agent, model):
    """The owner: wait for the status request and its link in the parent chat, then approve it."""
    try:
        request = wait_for(lambda: next((g for g in api("grants", token=OWNER)
                                         if g["asserted"]["agent"] == "status" and g["state"] == "requested"), None),
                           "status request", 150)
        assert request["policy"] == {"agent": agent, "mode": "ask"}
        wait_for(lambda: "/console/#grant/" + request["id"] in drive.parent_history(), "review link in the parent", 60)
        history = drive.parent_history()
        assert history.count("/console/#grant/") == 1, "only the Ask request posts a link"
        api(f"grants/{request['id']}/decision", {"decision": "approve", "revision": request["revision"]}, OWNER)
    except Exception as error:
        model.owner_error = error
        raise
