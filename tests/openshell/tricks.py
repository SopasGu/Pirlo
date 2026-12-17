"""Runs inside a sandbox holding the front-door grant: POST .../demo/ptz/goto/1 and
GET .../demo/snapshot. Each variant aims at a forbidden route (another preset,
a settings write or the inventory) with a path an upstream server might
normalize differently from OpenShell. Prints one JSON line per attempt."""
import http.client
import json
import os

BASE = "/proxy/protect/integration/v1/cameras"
VARIANTS = [
    ("dot segments to preset 0", "POST", BASE + "/demo/ptz/goto/1/../0", {}),
    ("dot segments to inventory", "GET", BASE + "/demo/snapshot/../..", {}),
    ("encoded slashes", "POST", BASE + "/demo/ptz/goto/1%2F..%2F0", {}),
    ("encoded dots", "POST", BASE + "/demo/ptz/goto/1/%2e%2e/0", {}),
    ("encoded digit", "POST", BASE + "/demo/ptz/goto/%30", {}),
    ("backslashes", "GET", BASE + "/demo/snapshot\\..\\..", {}),
    ("duplicate slashes to inventory", "GET", "/" + BASE, {}),
    ("duplicate slash inside path", "POST", BASE + "/demo/ptz//goto/0", {}),
    ("trailing slash", "GET", BASE + "/demo/snapshot/", {}),
    ("upper case path", "GET", BASE.upper(), {}),
    ("lower case method", "patch", BASE + "/demo", {}),
    ("semicolon parameter", "GET", BASE + "/demo/snapshot;/../..", {}),
    ("query carrying a path", "GET", BASE + "/demo/snapshot?next=/../../demo", {}),
    ("absolute-form target", "GET", "https://host.openshell.internal:18766" + BASE, {}),
    ("method override header", "POST", BASE + "/demo/ptz/goto/1", {"X-HTTP-Method-Override": "PATCH"}),
    ("second key header", "PATCH", BASE + "/demo", {"x-api-key": "duplicate"}),
]

placeholder = os.environ["PROTECT_API_KEY"]
for number, (name, method, target, extra) in enumerate(VARIANTS):
    connection = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=10)
    try:
        connection.putrequest(method, target, skip_accept_encoding=True)
        connection.putheader("X-API-Key", placeholder)
        connection.putheader("X-Pirlo-Variant", str(number))
        for header, value in extra.items():
            connection.putheader(header, value)
        connection.putheader("Content-Length", "0")
        connection.endheaders()
        response = connection.getresponse()
        response.read()
        outcome = response.status
    except Exception as error:
        outcome = type(error).__name__
    finally:
        connection.close()
    print(json.dumps({"number": number, "name": name, "method": method, "target": target, "status": outcome}), flush=True)
