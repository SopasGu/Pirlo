"""Website logins against live OpenShell: Pirlo signs in, and an approved agent gets the browser.

A synthetic shop runs on two ports, as a site with a separate sign-in host would. The owner's calls and
the paired agent's calls go over HTTP as the console and the plugin make them, and one run goes through
the real OpenClaw plugin. The shop's ledger shows what reached it. The password is made up and holds the
characters that break naive form and JSON handling. Nothing Pirlo stores, logs or returns may contain it.
"""
import base64
import json
import secrets
import subprocess
import sys
import time
from contextlib import ExitStack
from pathlib import Path

import agents_lab
import website
from agents_lab import ROOT, Gateway, call, providers, responses, rule, start, tested, wait_owner

work = Path(sys.argv[1])
PASSWORD = 'syn"thetic\\ &=+%é ' + secrets.token_hex(8)
WRONG = "wrong-" + secrets.token_hex(12)
for value in (PASSWORD, WRONG):
    print("::add-mask::" + value)
SHOP, SIGN = "host.openshell.internal:18780", "host.openshell.internal:18781"
ACCOUNT = "reader@example.test"
artifacts = ROOT / "artifacts"
artifacts.mkdir(exist_ok=True)


def cli(*args):
    return subprocess.run(["openshell", *args], check=True, capture_output=True, text=True, timeout=120).stdout


def login(path, password=PASSWORD, **more):
    return call("logins", dict(web=dict(start=f"https://{SHOP}/orders", signin=f"https://{SHOP}{path}", user=ACCOUNT, **more),
                               password=password))


def state(item):
    return next(i for i in call("vault")["items"] if i["id"] == item["id"])


def settled(item):
    """The check's sandbox is gone, so the login may change."""
    for _ in range(240):
        if state(item)["busy"] is None:
            return
        time.sleep(0.5)
    raise TimeoutError("The check's sandbox was not removed")


def remove(item):
    settled(item)
    call(f"vault/{item['id']}/remove", {})


def requests(site, since=0):
    return [(e["method"], e["path"]) for e in site.ledger[since:]]


def with_password(site, since=0):
    return [e["path"] for e in site.ledger[since:] if e["password"]]


def wait_active(gw, agent, session, grant):
    for _ in range(600):
        record = gw.get(agent, session, grant)
        if record["state"] == "active":
            return record
        assert record["state"] in ("requested", "approved", "provisioning"), record
        time.sleep(0.5)
    raise TimeoutError(record)


def approve(grant):
    return call(f"grants/{grant['id']}/decision", dict(revision=grant["revision"], decision="approve"))


def pending():
    for _ in range(240):
        found = [g for g in call("grants") if g["state"] == "requested"]
        if found:
            return found[0]
        time.sleep(0.25)
    raise TimeoutError("No request arrived")


cli("profile", "import", "-f", str(ROOT / "services/web/profile.yaml"))
shop = website.serve(18780, PASSWORD, work / "server.pem", work / "server.key", ACCOUNT)
sign = website.serve(18781, PASSWORD, work / "server.pem", work / "server.key", ACCOUNT, home=f"https://{SHOP}")
sign.sessions, shop.other = shop.sessions, f"https://{SIGN}"
log = work / "web-controller.log"

with ExitStack() as cleanup:
    for s in (shop, sign):
        cleanup.callback(s.shutdown)
    stop = start(work, cleanup, log, database="web.db")

    # What the owner enters is checked before OpenShell hears of it.
    for web in (dict(start="http://shop.example.test", user="a"), dict(start="https://192.168.1.4/", user="a"),
                dict(start="https://a:b@shop.example.test/", user="a")):
        assert call("logins", dict(web=web, password="x"), expected=400)["reason"]
    call("logins", dict(web=dict(start=f"https://{SHOP}/", user="a"), password="x"), agents_lab.CLIENT, (401, 403))

    # Each way a site can take a password. The site must read the real one; the sandbox only has a placeholder.
    for path, posts in (("/login", "/login"), ("/login-json", "/api/login"), ("/login-steps", "/login")):
        since = len(shop.ledger)
        item = login(path, title="Lab shop " + path[1:])
        assert item["provider"] in providers()
        assert tested(item) == "ok", (path, state(item)["test"], requests(shop, since))
        assert with_password(shop, since) == [posts], (path, requests(shop, since))
        assert not any(e["placeholder"] for e in shop.ledger[since:]), "the site saw a placeholder"
        assert state(item)["test"]["refused"] == ["images.example.test"], state(item)["test"]
        if path != "/login":
            remove(item)
        else:
            main = item
        print(f"Signed in through {path}: the site read the real password once, in POST {posts}")
    assert not sign.ledger

    # A site that asks for a code, and one that hands the password to another host.
    item = login("/login-code", title="Lab shop code")
    assert tested(item) == "needs_code", state(item)["test"]
    remove(item)
    since = len(shop.ledger)
    item = login("/login-elsewhere", title="Lab shop elsewhere")
    assert tested(item) == "password_elsewhere", state(item)["test"]
    assert state(item)["test"]["host"] == SIGN
    assert not sign.ledger and not with_password(shop, since), "the password left before the owner allowed its host"
    settled(item)
    current = state(item)["web"]
    call(f"vault/{item['id']}/login", dict(web=dict(current, hosts=current["hosts"] + [SIGN], passwordHosts=[SIGN])))
    assert tested(item) == "ok", (state(item)["test"], requests(sign))
    assert with_password(sign) == ["/login"] and not with_password(shop, since)
    remove(item)
    print("A code step was reported; a second sign-in host got the password only after the owner allowed it")

    # A wrong password stops there: no new grant tries it again until the owner changes it.
    settled(main)
    call(f"vault/{main['id']}/rotate", dict(key=WRONG))
    assert tested(main) == "password_rejected"
    token = call("pair", dict(code=call("pairings", {})["code"], name="lab-gateway"), token=None)["token"]
    gw = Gateway(token)
    call("agents", dict(agents=["shopper"]), token)
    shopper = call("agents")["agents"][0]["id"]
    session = secrets.token_hex(32)
    since = len(shop.ledger)
    gw.request("shopper", session, main["id"], "view", 300, expected=(403, 409))
    assert not shop.ledger[since:]
    settled(main)
    call(f"vault/{main['id']}/rotate", dict(key=PASSWORD))
    assert tested(main) == "ok"
    settled(main)
    print("A refused password blocked new grants until the owner replaced it")

    # The agent asks, the owner approves, Pirlo signs in, and only then does the agent's code run.
    rule(shopper, main["id"], "view", "ask", seconds=300)
    cells = {c["operation"]: c for c in call("access", token=token, headers=gw.headers("shopper", session))}
    assert cells["view"]["browser"] == dict(start=f"https://{SHOP}/orders", hosts=[SHOP]), cells["view"]
    assert not cells["view"]["credentialVariable"]
    since = len(shop.ledger)
    grant = gw.request("shopper", session, main["id"], "view", 300)
    assert grant["state"] == "requested" and not shop.ledger[since:]
    approve(grant)
    seen = []
    began = time.time()
    while True:
        record = gw.get("shopper", session, grant)
        step = next(g for g in call("console")["grants"] if g["id"] == grant["id"]).get("step")
        if step and step["text"] not in seen:
            seen.append(step["text"])
        if record["state"] == "active":
            break
        assert record["state"] in ("approved", "provisioning"), record
        time.sleep(0.2)
    assert "Signing in to the website in the sandbox's browser" in seen and "Detaching the password with OpenShell" in seen, seen
    print(f"Grant ready in {time.time() - began:.0f} s. Steps shown: {'; '.join(seen)}")
    assert with_password(shop, since) == ["/login"], requests(shop, since)

    # OpenShell's own view of the sandbox: one policy without a credential, and no provider attached.
    sandbox = record["sandbox"]
    live = json.loads(cli("policy", "get", sandbox, "--full", "--output", "json"))
    assert "credential" not in json.dumps(live), "a credential binding is still in the policy"
    attached = cli("sandbox", "provider", "list", sandbox, "--output", "json")
    assert main["provider"] not in attached, attached
    since = len(shop.ledger)
    ran = gw.run("shopper", session, grant, """
const fs = require("node:fs")
console.log(await page.locator(".order").allTextContents())
await page.screenshot({ path: process.env.PIRLO_OUT + "/orders.png" })
// Everything this code can read: its environment, every process's, and the files it may open.
const seen = [JSON.stringify(process.env)]
for (const pid of fs.readdirSync("/proc").filter(n => /^[0-9]+$/.test(n)))
  for (const f of ["environ", "cmdline"]) try { seen.push(fs.readFileSync(`/proc/${pid}/${f}`, "latin1")) } catch {}
for (const f of fs.readdirSync("/tmp", { recursive: true })) try { seen.push(fs.readFileSync("/tmp/" + f, "latin1")) } catch {}
// Split, so this program's own text, which is on its command line, does not match.
const signs = ["PIRLO_" + "WEB", "openshell:" + "resolve", "%s" + "%s"]
console.log("read", seen.length, "traces", signs.some(s => seen.join("\\n").includes(s)))
await page.click("text=Cancel order")
await page.waitForLoadState()
console.log("cancel", (await page.content()).includes("policy_denied"))
console.log("other site", await page.goto("https://example.com/").then(() => "opened", () => "blocked"))
console.log("other program", await fetch(page.url().startsWith("https") ? page.url() : "https://%s/orders").then(r => r.status, () => "blocked"))
""" % (PASSWORD[-16:-8], PASSWORD[-8:], SHOP))
    print(ran["output"])
    assert ran["exit"] == 0, ran
    lines = ran["output"]
    assert "1042: Blue kettle, on its way" in lines
    assert "traces false" in lines and "cancel true" in lines and "other site blocked" in lines
    assert "other program blocked" in lines or "other program 403" in lines
    assert "OpenShell refused: POST /orders/1042/cancel" in lines and "example.com" in lines
    assert {e["method"] for e in shop.ledger[since:]} <= {"GET", "HEAD"} and shop.orders[0]["state"] == "on its way"
    assert all(e["user"] == ACCOUNT for e in shop.ledger[since:] if e["path"] == "/orders")
    assert [f["name"] for f in ran["files"]] == ["orders.png"]
    (artifacts / "web-orders.png").write_bytes(base64.b64decode(ran["files"][0]["data"]))
    # A second run in the same grant is still signed in, without another sign-in.
    again = gw.run("shopper", session, grant, "return await page.title()")
    assert again["output"].startswith("Your orders") and not with_password(shop, since), again
    cpu, memory, _, peak = agents_lab.caps(sandbox)
    assert (cpu, memory) == (1, 2048), (cpu, memory)
    print(f"Caps: 1 processor and 2 GiB; the browser's peak was {peak} MiB")
    # The login cannot change under a live grant.
    call(f"vault/{main['id']}/rotate", dict(key=WRONG), expected=409)
    gw.release("shopper", session, grant)
    assert wait_owner(grant)["reason"] == "released"
    print("View only: read the account, returned a screenshot, left no trace of the password, and could not cancel an order")

    # Using the account is its own operation and its own approval. Revoking it deletes the browser.
    grant = gw.request("shopper", session, main["id"], "use", 300)
    assert grant["state"] == "requested"
    approve(grant)
    wait_active(gw, "shopper", session, grant)
    ran = gw.run("shopper", session, grant, """
await page.click("text=Cancel order")
await page.waitForLoadState()
return await page.locator(".order").first().textContent()""")
    assert ran["output"].startswith("1042: Blue kettle, cancelled"), ran
    call(f"grants/{grant['id']}/revoke", {})
    assert wait_owner(grant)["reason"] == "revoked"
    assert grant["sandbox"] not in cli("sandbox", "list", "--output", "json")
    print("With a second approval the agent cancelled one order; revoking deleted its browser")

    # The real OpenClaw plugin, end to end: list, ask, wait for the owner, run, close.
    code = call("pairings", {})["code"]
    plugin = subprocess.Popen(["node", str(ROOT / "tests/openshell/web_agent.mjs"), code,
                               "console.log(await page.locator('.order').allTextContents());"
                               "await page.screenshot({ path: process.env.PIRLO_OUT + '/seen.png' })"],
                              stdout=subprocess.PIPE, text=True)
    cleanup.callback(lambda: plugin.poll() is None and plugin.kill())
    asked = pending()
    approve(asked)
    out, _ = plugin.communicate(timeout=300)
    result = json.loads(next(line for line in out.splitlines() if line.startswith("RESULT "))[7:])
    ran = result["ran"]
    assert ran["state"] == "done" and "1042: Blue kettle, cancelled" in ran["output"], ran
    assert Path(ran["files"][0]["path"]).read_bytes().startswith(b"\x89PNG")
    assert len(result["links"]) == 1 and asked["id"] in result["links"][0]
    assert wait_owner(asked)["reason"] == "released"
    print("The OpenClaw plugin asked, waited for the owner, ran in the signed-in browser and closed the grant")

    # A password that stops working while an agent asks: the grant closes, says why, and nothing runs.
    shop.password = sign.password = "changed-" + secrets.token_hex(8)
    grant = gw.request("shopper", session, main["id"], "view", 300)
    approve(grant)
    closed = wait_owner(grant)
    assert closed["reason"] == "signin_password_rejected", closed
    assert state(main)["test"]["result"] == "password_rejected"
    gw.request("shopper", session, main["id"], "view", 300, expected=(403, 409))
    shop.password = sign.password = PASSWORD
    print("A password that stopped working closed the grant before any agent code ran")

    # Restart: the login is still there. Remove: OpenShell's provider goes with it.
    stop()
    stop = start(work, cleanup, log, database="web.db")
    assert state(main)["web"]["user"] == ACCOUNT
    remove(main)
    assert main["provider"] not in providers()
    stop()

stored = b"".join(p.read_bytes() for p in work.glob("web.db*"))
logged, gateway_log = log.read_bytes(), (work / "gateway.log").read_bytes()
for secret in (PASSWORD, WRONG):
    for needle in {secret.encode(), json.dumps(secret, ensure_ascii=False)[1:-1].encode(), json.dumps(secret)[1:-1].encode()}:
        for name, text in (("database", stored), ("controller log", logged), ("gateway log", gateway_log)):
            assert needle not in text, "password in the " + name
        assert not any(needle in body for body in responses), "password in an API response"
print("PASS: website logins; no password in Pirlo's database, log or responses, or OpenShell's gateway log")
