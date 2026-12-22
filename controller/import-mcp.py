"""Build a reviewable Pirlo service from a tools/list snapshot and an owner's explicit selection."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

from mcp_client import fingerprint, require, unique


def read(path):
    with open(path, "rb") as f:
        value = f.read(262145)
    require(len(value) <= 262144)
    return json.loads(value, object_pairs_hook=unique)


def generate(snapshot, selection):
    result = snapshot.get("result", snapshot)
    require("nextCursor" not in result and 0 < len(result["tools"]) <= 256)
    tools = {t["name"]: t for t in result["tools"]}
    require(len(tools) == len(result["tools"]))
    # "auth": "bearer" sends the owner's token as Authorization: Bearer. Without it the key goes in X-API-Key.
    require(set(selection) - {"auth"} == {"title", "provider", "host", "port", "path", "tools"})
    require(selection.get("auth", "api_key") in ("api_key", "bearer"))
    bearer = selection.get("auth") == "bearer"
    route = "POST " + selection["path"]
    ops = {}
    for selected in selection["tools"]:
        require(set(selected) == {"name", "arguments"})
        name = selected["name"]
        tool = tools[name]
        schema = tool["inputSchema"]
        args = dict(sorted(selected["arguments"].items()))
        require(schema["type"] == "object" and set(schema.get("required", [])) <= set(args))
        for key, values in args.items():
            spec = schema["properties"][key]
            require(isinstance(values, list) and values)
            for value in values:
                require(type(value) is {"string": str, "integer": int, "boolean": bool}[spec["type"]])
                require("enum" not in spec or value in spec["enum"])
        rule = dict(tool=name, fingerprint=fingerprint(tool), arguments=args)
        raw = json.dumps(rule, separators=(",", ":"), ensure_ascii=False).encode()
        op = "mcp_" + hashlib.sha256(raw).hexdigest()[:24]
        require(op not in ops)
        ops[op] = dict(title=name, description="Owner-selected MCP tool", allow=[route],
                       max_seconds=120, mcp=rule)
    image = "python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
    # Agents read this every turn. Tool descriptions from the server are not trusted, so Pirlo writes it.
    service = dict(title=selection["title"],
                   description=f"MCP tools at {selection['host']}, chosen by the owner: " + ", ".join(t["name"] for t in selection["tools"])[:120] + ".",
                   provider=selection["provider"], profile="pirlo-bearer" if bearer else "pirlo-mcp",
                   credential=dict(variable="PIRLO_BEARER_TOKEN", header="Authorization", scheme="bearer") if bearer
                   else dict(variable="PIRLO_MCP_KEY", header="X-API-Key"),
                   sandbox=dict(image=image, binary="/usr/local/bin/python3.12"))
    vault = dict(destination=dict(hosts=[selection["host"]], ports=[selection["port"]]),
                 test=dict(route=route, expect=200))
    return dict(protocol="mcp", service=service, vault=vault, operations=ops)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: python3 controller/import-mcp.py tools-list.json selection.json")
    try:
        output = json.dumps(generate(read(sys.argv[1]), read(sys.argv[2])), indent=2, ensure_ascii=False)
        # Use exactly the same strict parser as startup, suppressing input details on failure.
        subprocess.run(["node", "--input-type=module", "-e",
                        "import {loadService} from './service.ts';import fs from 'node:fs';loadService(fs.readFileSync(0,'utf8'))"],
                       input=output.encode(), cwd=Path(__file__).resolve().parent, check=True, stderr=subprocess.DEVNULL)
        print(output)
    except Exception:
        sys.exit("Import refused. Check the tool snapshot, selection, supported scalar values and endpoint.")
