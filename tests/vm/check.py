"""Run as claw inside the disposable guest, against only this lab's endpoints."""
import http.client
import secrets
import socket
from pathlib import Path

assert not Path("/var/run/docker.sock").exists()
assert not Path.home().joinpath(".local/state/openshell").exists()
# The QEMU user network's host address must not provide another route.
for port in (17670, 18766, 18767, 18768):
    try:
        conn = socket.create_connection(("10.0.2.2", port), timeout=2)
    except OSError:
        continue
    conn.close()
    raise AssertionError(f"Unexpected direct host route on port {port}")
for port in (17670, 18766, 18768):
    try:
        conn = socket.create_connection(("127.0.0.1", port), timeout=1)
    except OSError:
        continue
    conn.close()
    raise AssertionError(f"Unexpected forwarded service on port {port}")
token = Path.home().joinpath(".pirlo-front").read_text().strip()
headers = {"Tailscale-User-Login": "owner@example.test", "X-Pirlo-Console": "1",
           "Authorization": "Bearer " + token, "X-Pirlo-Session": secrets.token_hex(32)}
for path, expected in (("/v1/operations", 200), ("/v1/console", 403), ("/console/", 404)):
    client = http.client.HTTPConnection("127.0.0.1", 18767, timeout=5)
    client.request("GET", path, headers=headers)
    response = client.getresponse()
    assert response.status == expected, (path, response.status)
    client.close()
print("PASS: guest reaches the worker API only. No owner, camera, Docker or gateway route.")
