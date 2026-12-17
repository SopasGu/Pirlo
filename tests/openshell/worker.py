"""Runs inside each sandbox. Retain the original credential reference across detach."""
import hashlib
import http.client
import json
import os
import sys
import time
from pathlib import Path

role, key_digest, front_digest = sys.argv[1:]
placeholder = os.environ["PROTECT_API_KEY"]
assert placeholder and hashlib.sha256(placeholder.encode()).hexdigest() != key_digest
print(role, "received a placeholder distinct from the provider key")

connection = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=10)
base = "/proxy/protect/integration/v1/cameras"


def request(method, suffix, expected):
    connection.request(method, base + suffix, headers={"X-API-Key": placeholder})
    response = connection.getresponse()
    body = response.read()
    print(role, method, suffix or "inventory", response.status)
    assert response.status == expected, (response.status, expected)
    if expected == 500:
        # OpenShell 0.1.12 distinguishes a revoked reference from a route denial.
        assert json.loads(body)["error"] == "credential_unavailable"
        print("Verified credential_unavailable from the OpenShell proxy")
    return body


request("PATCH", "/demo", 403)
if role in ("front", "front-once"):
    request("GET", "", 403)
    request("POST", "/demo/ptz/goto/0", 403)
    request("POST", "/demo/ptz/goto/1", 204)
    image = request("GET", "/demo/snapshot", 200)
    assert hashlib.sha256(image).hexdigest() == front_digest
    print("Verified the synthetic front-door image after preset movement")
    if role == "front-once":
        connection.close()
        sys.exit(0)
    initial_socket = connection.sock
    deadline = time.monotonic() + 90
    while not Path("/tmp/retry").exists():
        if time.monotonic() > deadline:
            raise TimeoutError("No revocation signal")
        time.sleep(0.2)
    if initial_socket is not None:
        try:
            request("GET", "/demo/snapshot", 500)
        except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError):
            print("Existing connection closed on retry")
        finally:
            connection.close()
    # A closed socket alone does not establish that the reference was revoked.
    request("GET", "/demo/snapshot", 500)
    print("Original reference denied on a fresh connection")
else:
    request("GET", "/demo/snapshot", 403)
    request("POST", "/demo/ptz/goto/1", 403)
    inventory = request("GET", "", 200)
    assert [(camera["id"], camera["state"]) for camera in json.loads(inventory)] == [("demo", "CONNECTED")]
    if role == "outage":
        print("Waiting for outage retry", flush=True)
        deadline = time.monotonic() + 90
        while not Path("/tmp/retry").exists():
            if time.monotonic() > deadline:
                raise TimeoutError("No outage signal")
            time.sleep(0.1)
        connection.close()
        request("GET", "", 200)
connection.close()
