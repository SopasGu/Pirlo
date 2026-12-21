"""Single, recorded paired OpenClaw test with scripted tool calls and synthetic camera."""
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
from controller_lab import OWNER, CLIENT, api, assert_removed, stop
from vault_lab import lan_receiver, LAN, LAN_CAMERA
from urllib.error import URLError
from drive import CODE, EXPECTED, GATEWAY_TOKEN, HOME, PARENT_DENY, TOOLS as LEGACY_TOOLS, agent_command, agent_file, gateway_command

TOOLS = [*LEGACY_TOOLS, "pirlo_run"]
PROGRAM = drive.PRELUDE.replace('"host.openshell.internal", 18766', f'"{LAN}", 443') + f"""
camera = "{LAN_CAMERA}"
print("move", call("POST", "/" + camera + "/ptz/goto/1")[0])
status, body = call("GET", "/" + camera)
print("status", status, json.loads(body)["name"], json.loads(body)["state"])
"""


QUESTION = "Is the front door camera online? Please don't move it."
SUMMARY = "The front door camera is online. Its position has not changed."


def config(code):
    base = drive.config()
    base["plugins"]["entries"]["pirlo"] = {"enabled": True, "config": {"mode": "paired", "pairingCode": code, "gatewayName": "home"}}
    base["agents"]["list"] = [{"id": "main", "default": True, "tools": {"allow": ["pirlo"]}}]
    return base


def respond(request, state):
    messages = request["messages"]
    results = [m["content"] for m in messages if m["role"] == "tool"]
    assert set(t["function"]["name"] for t in request["tools"]) == set(TOOLS), [t["function"]["name"] for t in request["tools"]]
    assert all(s not in json.dumps(request) for s in [OWNER, GATEWAY_TOKEN])
    if not results:
        return [("pirlo_list_access", {})]
    if len(results) == 1:
        [cell] = json.loads(results[0])["access"]
        assert (cell["operation"], cell["mode"]) == ("view", "ask")
        field = next(f for f in cell["inputs"] if f["name"] == "camera")
        selected = next(o["id"] for o in field["options"] if o["label"] == "Front Door")
        assert selected == LAN_CAMERA
        return [("pirlo_run", {"resource": cell["resource"], "operation": "view", "values": {"camera": selected}, "purpose": "Check whether the front door camera is online", "seconds": 60, "code": PROGRAM})]
    output = json.loads(results[-1])
    assert output["state"] == "done" and output["exit"] == 0, output
    assert output["output"].splitlines() == ["key [credential reference]", "move 403", "status 200 Front Door CONNECTED"]
    print("OPENSHELL RESULT", output["output"], flush=True)
    return SUMMARY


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
        key = secrets.token_hex(24)
        print("::add-mask::" + key)
        camera = lan_receiver(work, key)
        cleanup.callback(camera.shutdown)
        subprocess.run(["openshell", "profile", "import", "-f", "../../services/protect/profile.yaml"], check=True)
        env = {k:v for k,v in os.environ.items() if not k.startswith("PIRLO_")}
        env.update(PIRLO_DB=str(work / "first.db"), PIRLO_OWNER_TOKEN=OWNER, PIRLO_CLIENT_TOKEN=CLIENT,
                   PIRLO_CATALOG_ONLY="1", PIRLO_PAIRED="1", NODE_EXTRA_CA_CERTS=str(work / "ca.pem"))
        app = subprocess.Popen(["node", "../../controller/server.ts"], env=env)
        cleanup.callback(stop, app)
        for _ in range(120):
            assert app.poll() is None
            try:
                api("agents", token=OWNER)
                break
            except URLError:
                time.sleep(.25)
        def setup(phase):
            return subprocess.run(["node", str(Path(__file__).with_name("film_setup.cjs"))],
                                  input=json.dumps({"phase": phase, "owner": OWNER, "key": key, "host": LAN}),
                                  text=True, stdout=subprocess.PIPE, check=True, timeout=200).stdout.strip()
        code = setup("pair")
        assert code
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
                view = wait_for(lambda: (v := owner_view()) and len(v["agents"]) == 1 and v, "agents reported")
                assert [g["name"] for g in view["gateways"]] == ["home"]
                ids = {a["name"]: a["id"] for a in view["agents"]}
                assert set(ids) == {"main"}
                setup("vault")
                assert not api("agents", token=OWNER)["firstAsk"]
                assert all(auth for _,auth in camera.ledger) and camera.ledger
                print("SETUP", camera.ledger, flush=True)
                camera.ledger.clear()
                owner = threading.Thread(target=approve_status, args=(ids["main"], model), daemon=True)
                owner.start()
                result = subprocess.run(gateway_command("agent", "--agent", "main", "--message", QUESTION, "--timeout", "180"),
                                        timeout=210, cwd="/tmp", text=True, stdout=subprocess.PIPE)
                print("OpenClaw", result.returncode, result.stdout[-300:])
                assert model.combined.wait(12)
                owner.join(timeout=100)
                assert not owner.is_alive() and not getattr(model, "owner_error", None)
                assert SUMMARY in drive.parent_history()
                [grant] = api("grants", token=OWNER)
                assert grant["state"] == "closed" and grant["reason"] == "released"
                assert_removed(grant)
                assert camera.ledger == [(("GET", "/" + LAN_CAMERA), True)] and camera.slot == 0, camera.ledger
                print("RECEIVER", camera.ledger, flush=True)
                print("CLEANUP", grant["id"][-6:], "closed / sandbox absent", flush=True)
            finally:
                gateway.terminate()
                gateway.wait(timeout=20)
                model.shutdown()


def approve_status(agent, model):
    """The owner: wait for the status request and its link in the parent chat, then approve it."""
    try:
        request = wait_for(lambda: next((g for g in api("grants", token=OWNER)
                                         if g["asserted"]["agent"] == "main" and g["state"] == "requested"), None),
                           "status request", 150)
        assert request["policy"] == {"agent": agent, "mode": "ask"}
        wait_for(lambda: "/console/#grant/" + request["id"] in drive.parent_history(), "review link in the parent", 60)
        history = drive.parent_history()
        assert history.count("/console/#grant/") == 1, "only the Ask request posts a link"
        subprocess.run(["node", str(Path(__file__).with_name("film.cjs"))], input=json.dumps({"owner": OWNER,
                       "gateway": GATEWAY_TOKEN, "id": request["id"]}), text=True, timeout=150, check=True)
    except Exception as error:
        model.owner_error = error
        raise
