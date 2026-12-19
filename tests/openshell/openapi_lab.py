"""Import the pinned vendor document used in fidelity.py. Traffic stays on the dummy LAN."""
import json
import os
import secrets
import subprocess
from contextlib import ExitStack
from pathlib import Path

from agents_lab import OWNER, ROOT, Gateway, call, rule, start, tested, wait_owner, responses
from vault_lab import LAN, lan_receiver, in_sandbox


def run(work):
    key = secrets.token_hex(24)
    print("::add-mask::" + key)
    subprocess.run(["openshell", "profile", "import", "-f", str(ROOT / "services/openapi/profile.yaml")], check=True)
    log = work / "openapi-controller.log"
    snapshot = (Path(os.environ["RUNNER_TEMP"]) / "protect-openapi.json").read_text()
    with ExitStack() as cleanup:
        lan = lan_receiver(work, key)
        cleanup.callback(lan.shutdown)
        def boot():
            return start(work, cleanup, log, ROOT / "services/status-lab/operations.yaml", "catalog.db")
        stop = boot()
        path = "catalog/openapi/"
        code = call("pairings", {})["code"]
        token = call("pair", dict(code=code, name="test-import"), token=None)["token"]
        call("agents", dict(agents=["reader"]), token)
        agent = call("agents")["agents"][0]["id"]
        gateway = Gateway(token)
        session = secrets.token_hex(32)
        call(path + "preview", dict(spec="{}"), token, 404, gateway.headers("reader", session))
        preview = call(path + "preview", dict(spec=snapshot))
        assert preview["counts"]["total"] == 83, preview.get("refused")
        selection = dict(spec=snapshot, title="Imported Protect", base=f"https://{LAN}/proxy/protect/integration",
                         operations=["GET /v1/cameras"], test="GET /v1/meta/info", seconds=120)
        view = call(path + "review", selection)
        operation, = view["operations"]
        root = "/proxy/protect/integration/v1/cameras"
        assert operation["route"] == root
        data = dict(selection=selection, revision=view["revision"], confirm=True)
        call(path + "register", dict(data, selection=dict(selection, seconds=60)), expected=409)
        service = call(path + "register", data)["registered"]
        item = call("vault", dict(service=service, host=LAN, port=443, fields={}, key=key))
        assert tested(item) == "ok"
        stop()
        stop = boot()
        assert call("catalog")["registered"][0]["id"] == service
        # An import grants nothing: the agent can only ask the first time, and the service text it
        # reads is Pirlo's own, never the uploaded description's.
        offered = call("access", token=token, headers=gateway.headers("reader", session))
        assert [(c["operation"], c["mode"]) for c in offered] == [(operation["id"], "first")], offered
        assert offered[0]["about"] == f"An API at {LAN}, added by the owner from an OpenAPI description.", offered[0]["about"]
        assert call("settings/first-ask", dict(on=False)) == dict(on=False)
        assert call("access", token=token, headers=gateway.headers("reader", session)) == []
        rule(agent, item["id"], operation["id"], "auto", seconds=120, hours=1)
        grant = gateway.request("reader", session, item["id"], operation["id"])
        gateway.wait("reader", session, grant)
        lan.ledger.clear()
        assert in_sandbox(grant["sandbox"], 443, "X-API-Key", "OPENAPI_API_KEY", f"GET {root}",
                          f"POST {root}", "GET /proxy/protect/integration/v1/meta/info", host=LAN) == [200, 403, 403]
        assert len(lan.ledger) == 1 and lan.ledger[0][1] is True, lan.ledger
        gateway.release("reader", session, grant)
        wait_owner(grant)
        call(f"vault/{item['id']}/remove", {})
        call(f"catalog/{service}/remove", {})
        # The same import on the owner's phone, plus a built-in service, both removed at the end.
        choice = dict(base=selection["base"], operations=selection["operations"], test=selection["test"],
                      route="GET " + root)
        phone = subprocess.run(["node", str(ROOT / "tests/console/catalog.cjs")], cwd=ROOT, timeout=300,
                               env=dict(os.environ, PIRLO_OWNER=OWNER, PIRLO_SPEC=str(Path(os.environ["RUNNER_TEMP"])
                                                                                     / "protect-openapi.json"),
                                        PIRLO_IMPORT=json.dumps(choice)))
        assert phone.returncode == 0, "The phone catalog run failed"
        assert call("catalog")["registered"] == []
        stop()
    for data in [log.read_bytes(), *responses, *(p.read_bytes() for p in work.glob("catalog.db*"))]:
        assert key.encode() not in data
    print("PASS: pinned Protect OpenAPI upload, owner review, restart, no implicit agent access, exact GET only")
