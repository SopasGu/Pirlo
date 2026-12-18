"""Run as claw on the agent side (nested guest or agent runner), against only this lab's endpoints."""
import http.client
import os
import secrets
import socket
from pathlib import Path
from urllib.parse import urlsplit

API = urlsplit(os.environ.get("PIRLO_API", "http://127.0.0.1:18767"))
# Two-runner lab: control's tailnet address. Only the worker API may answer there.
CONTROL = os.environ.get("PIRLO_CONTROL")


def reachable(host, port, timeout):
    try:
        conn = socket.create_connection((host, port), timeout=timeout)
    except OSError:
        return False
    conn.close()
    return True


assert not Path.home().joinpath(".local/state/openshell").exists()
if CONTROL:
    # The agent runner has its own Docker daemon, which claw cannot use. Control's is out of reach.
    assert not os.access("/var/run/docker.sock", os.W_OK)
    assert API.hostname == CONTROL and API.port == 18767
    # Policy must drop everything else on control, including SSH, the gateway, mock and owner proxy.
    for port in (22, 17670, 18766, 18768):
        assert not reachable(CONTROL, port, 3), f"Unexpected tailnet route to control port {port}"
    # The worker API must not also arrive through a forward.
    assert not reachable("127.0.0.1", 18767, 1), "Unexpected forwarded worker API"
else:
    assert not Path("/var/run/docker.sock").exists()
    # The QEMU user network's host address must not provide another route.
    for port in (17670, 18766, 18767, 18768):
        assert not reachable("10.0.2.2", port, 2), f"Unexpected direct host route on port {port}"
for port in (17670, 18766, 18768):
    assert not reachable("127.0.0.1", port, 1), f"Unexpected forwarded service on port {port}"
token = Path.home().joinpath(".pirlo-front").read_text().strip()
headers = {"Tailscale-User-Login": "owner@example.test", "X-Pirlo-Console": "1",
           "Authorization": "Bearer " + token, "X-Pirlo-Session": secrets.token_hex(32)}
for path, expected in (("/v1/operations", 200), ("/v1/console", 403), ("/console/", 404)):
    client = http.client.HTTPConnection(API.hostname, API.port, timeout=5)
    client.request("GET", path, headers=headers)
    response = client.getresponse()
    assert response.status == expected, (path, response.status)
    client.close()
where = "over the tailnet" if CONTROL else "through its one forward"
print(f"PASS: agent side reaches the worker API only, {where}. No owner, camera, Docker or gateway route.")
