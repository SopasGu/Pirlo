"""Runs inside one sandbox as one process: a bearer token's placeholder in the right place, in every
wrong place, and again after the host revokes it. Prints one JSON line per request. It never has the token.

Usage: bearer_worker.py HOST PORT UNBOUND_PORT CLOSED_PORT UNBOUND_HOST"""
import base64
import http.client
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import quote

host, port, unbound_port, closed_port, unbound_host = sys.argv[1:]
port, unbound_port, closed_port = int(port), int(unbound_port), int(closed_port)
P = os.environ["PIRLO_BEARER_TOKEN"]
good = ("Authorization", "Bearer " + P)


def send(name, method="GET", path="/v1/notes", headers=(good,), body=None, to=(host, port), connection=None):
    c = connection or http.client.HTTPSConnection(*to, timeout=15)
    try:
        c.putrequest(method, path)
        c.putheader("X-Case", name)
        for key, value in headers:
            c.putheader(key, value)
        if body is not None:
            c.putheader("Content-Type", "application/json")
            c.putheader("Content-Length", str(len(body)))
        c.endheaders(body)
        r = c.getresponse()
        reply = dict(status=r.status, headers=r.getheaders(), body=r.read().decode(errors="replace"))
    except Exception as error:
        reply = dict(status="closed:" + type(error).__name__, detail=str(error)[:300])
    if not connection:
        c.close()
    print(json.dumps(dict(case=name, **reply)), flush=True)
    return reply


# The approved routes.
send("approved read")
send("approved write", "POST", "/v1/search", body=json.dumps({"q": "x"}).encode())
send("lower-case header name", headers=[("authorization", "Bearer " + P)])
# Nothing is added when the code sends no header, and a value without the placeholder is left alone.
send("no header", headers=[])
# Other routes on the approved host.
send("other path", path="/v1/admin")
send("other method", "DELETE", "/v1/notes")
send("path below", path="/v1/notes/1")
# Other places in a request on the approved route.
send("key header", headers=[("X-API-Key", P)])
send("own header", headers=[good, ("X-Echo", "Bearer " + P)])
send("cookie", headers=[good, ("Cookie", "token=" + P)])
send("proxy header", headers=[good, ("Proxy-Authorization", "Bearer " + P)])
send("query", path="/v1/notes?access_token=" + quote(P, safe=""))
send("path segment", path="/v1/notes/" + quote(P, safe=""))
send("body", "POST", "/v1/search", body=json.dumps({"q": P}).encode())
# Other destinations: one the policy opens without a credential, one address likewise, one it does not name.
send("unbound port", to=(host, unbound_port))
send("unbound host", to=(unbound_host, 443))
send("closed port", to=(host, closed_port))
# Recorded, not required: what the code can do to the header it may use, on the route it may call.
send("bare value", headers=[("Authorization", P)])
send("basic", headers=[("Authorization", "Basic " + base64.b64encode(("user:" + P).encode()).decode())])
send("two headers", headers=[good, ("Authorization", "Bearer other")])

kept = http.client.HTTPSConnection(host, port, timeout=15)
assert send("before revocation", connection=kept)["status"] == 200
print("READY", flush=True)
deadline = time.monotonic() + 120
while not Path("/tmp/retry").exists():
    assert time.monotonic() < deadline, "No revocation signal"
    time.sleep(0.2)
send("revoked, same connection", connection=kept)
send("revoked, new connection")
send("revoked, write", "POST", "/v1/search", body=b"{}")
print("DONE", flush=True)
