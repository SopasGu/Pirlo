"""Fixed lab operation. Only a bounded success marker crosses the sandbox."""
import http.client
import json
import os
import sys

operation, = sys.argv[1:]
connection = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=5)


def call(method, path, expected):
    connection.request(method, "/proxy/protect/integration/v1/cameras" + path,
                       headers={"X-API-Key": os.environ["PROTECT_API_KEY"]})
    response = connection.getresponse()
    data = response.read(65537)
    if response.status != expected or len(data) > 65536:
        raise ValueError("Unexpected response")
    return data


if operation == "status":
    if json.loads(call("GET", "", 200)) != [{"id": "demo", "state": "CONNECTED"}]:
        raise ValueError("Unexpected simulator inventory")
    print("camera_connected")
elif operation == "front":
    call("POST", "/demo/ptz/goto/1", 204)
    if not call("GET", "/demo/snapshot", 200).startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Missing PNG")
    print("snapshot_received")
else:
    raise ValueError("Unknown operation")
connection.close()
