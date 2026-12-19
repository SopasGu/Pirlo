"""S8.1, mock half: check the synthetic Protect service against the official OpenAPI file.

Usage: fidelity.py OPENAPI_JSON OPERATIONS_YAML
Every response the mock can give for the demonstrated operations must use a
documented status and content type, and JSON bodies must validate against the
documented schema. Every route in the operations file must be a documented path."""
import http.client
import json
import re
import secrets
import sys
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

import protect_mock

spec_path, operations_path = sys.argv[1:]
spec = json.loads(Path(spec_path).read_text())
registry = Registry().with_resource("urn:protect", Resource.from_contents(spec, default_specification=DRAFT202012))
key = secrets.token_hex(32)
server = protect_mock.serve(key, ("127.0.0.1", 0))
port = server.server_address[1]
base = "/proxy/protect/integration"
failures = []
checked = []


def template(path):
    """Find the documented path template matching a concrete path."""
    for documented in spec["paths"]:
        pattern = "^" + re.sub(r"\\\{[^}]+\\\}", "[^/]+", re.escape(documented)) + "$"
        if re.match(pattern, path):
            return documented
    return None


def anchored(schema):
    """Point local references in a response schema at the registered OpenAPI document."""
    if isinstance(schema, dict):
        return {k: ("urn:protect" + v if k == "$ref" and v.startswith("#/") else anchored(v)) for k, v in schema.items()}
    if isinstance(schema, list):
        return [anchored(item) for item in schema]
    return schema


def validate(instance, schema, where):
    schema = anchored(schema)
    validator = Draft202012Validator(schema, registry=registry)
    for error in validator.iter_errors(instance):
        failures.append(f"{where}: {'/'.join(map(str, error.absolute_path)) or 'body'}: {error.message[:160]}")


def call(method, path, body=None, authenticated=True, expect=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    headers = {"X-API-Key": key} if authenticated else {}
    if body is not None:
        body = json.dumps(body)
        headers["Content-Type"] = "application/json"
    connection.request(method, base + path, body=body, headers=headers)
    response = connection.getresponse()
    data = response.read()
    connection.close()
    where = f"{method} {path} -> {response.status}"
    documented = template(path.split("?")[0])
    operation = spec["paths"].get(documented, {}).get(method.lower()) if documented else None
    if expect is not None and response.status != expect:
        failures.append(f"{where}: expected {expect}")
    if not operation:
        failures.append(f"{where}: not a documented operation")
        return response.status, data
    responses = operation["responses"]
    entry = responses.get(str(response.status)) or responses.get("default")
    if entry is None:
        failures.append(f"{where}: undocumented status")
        return response.status, data
    content = entry.get("content", {})
    kind = (response.getheader("Content-Type") or "").split(";")[0]
    if not content:
        if data:
            failures.append(f"{where}: body where none is documented")
    elif kind not in content:
        failures.append(f"{where}: content type {kind or 'none'} not in {sorted(content)}")
    elif kind == "application/json":
        validate(json.loads(data), content[kind]["schema"], where)
    elif kind == "image/jpeg" and not data.startswith(b"\xff\xd8\xff"):
        failures.append(f"{where}: body is not a JPEG")
    checked.append(where)
    return response.status, data


camera = protect_mock.CAMERA_ID
call("GET", "/v1/meta/info", expect=200)
call("GET", "/v1/cameras", expect=200)
call("GET", f"/v1/cameras/{camera}", expect=200)
call("GET", "/v1/cameras/unknown", expect=404)
call("GET", "/v1/cameras", authenticated=False, expect=401)
call("GET", f"/v1/cameras/{camera}/snapshot", expect=200)
call("GET", f"/v1/cameras/{camera}/snapshot?highQuality=true&channel=main", expect=200)
call("GET", f"/v1/cameras/{camera}/snapshot?highQuality=yes", expect=400)
call("POST", f"/v1/cameras/{camera}/ptz/goto/1", expect=204)
_, front = call("GET", f"/v1/cameras/{camera}/snapshot", expect=200)
call("POST", f"/v1/cameras/{camera}/ptz/goto/-1", expect=204)
call("POST", f"/v1/cameras/{camera}/ptz/goto/x", expect=400)
call("PATCH", f"/v1/cameras/{camera}", body={"name": "Renamed"}, expect=200)
call("PATCH", f"/v1/cameras/{camera}", body={"micVolume": 0}, expect=400)
assert front == protect_mock.FRONT_VIEW and server.settings_writes == 1

# The operations file may only name documented routes.
service = yaml.safe_load(Path(operations_path).read_text())
# Owner-entered Vault fields fill a single path segment each; any sample value finds the documented template.
vault = service.get("vault", {})
# Per-request inputs do the same, and each listed input's pick-list route must be documented too.
inputs = service.get("inputs", {})
params = {**service.get("params", {}), **{name: "1" for name in [*vault.get("fields", {}), *inputs]}}
routes = [(name, route) for name, operation in service["operations"].items() for route in operation["allow"]]
if vault:
    routes.append(("vault.test", vault["test"]["route"]))
routes += [(f"inputs.{name}.choices", spec_["choices"]["route"]) for name, spec_ in inputs.items() if "choices" in spec_]
for name, route in routes:
    method, path = route.split(" ", 1)
    path = path.format(**params).removeprefix(base)
    documented = template(path)
    if not documented or method.lower() not in spec["paths"][documented]:
        failures.append(f"{name}: {route} is not documented")
    else:
        checked.append(f"{name}: {method} {documented}")

server.shutdown()
print(f"Checked {len(checked)} responses and routes against {spec['info']['title']} ({Path(spec_path).name})")
for line in checked:
    print("  ok", line)
for line in failures:
    print("  FAIL", line)
if failures:
    sys.exit(1)
print("PASS: the mock follows the official API for every demonstrated operation")
