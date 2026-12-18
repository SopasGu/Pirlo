"""Run as claw on the agent runner: one worker API call, as the OpenClaw plugin makes it.

Arguments: role task method path [json-body] [forge]. Prints {"status", "body"} as JSON,
or {"status": null, "error"} when Pirlo is unreachable. The token never leaves this host.
"""
import hashlib
import hmac
import http.client
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

role, task, method, path = sys.argv[1:5]
body = sys.argv[5] if len(sys.argv) > 5 and sys.argv[5] else None
api = urlsplit(os.environ.get("PIRLO_API", "http://127.0.0.1:18767"))
token = Path.home().joinpath(".pirlo-" + role).read_text().strip()
headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
           "X-Pirlo-Session": hmac.new(token.encode(), task.encode(), hashlib.sha256).hexdigest()}
if sys.argv[6:] == ["forge"]:
    # A compromised agent can send any header. Only the Serve socket may assert the owner.
    headers.update({"Tailscale-User-Login": "owner@example.test", "X-Pirlo-Console": "1",
                    "X-Forwarded-Host": "127.0.0.1:18768", "X-Forwarded-Proto": "https"})
try:
    connection = http.client.HTTPConnection(api.hostname, api.port, timeout=60)
    connection.request(method, "/v1/" + path, body=body, headers=headers)
    response = connection.getresponse()
    data = response.read()
    print(json.dumps({"status": response.status, "body": json.loads(data) if data else None}))
except OSError as error:
    print(json.dumps({"status": None, "error": type(error).__name__}))
