"""Fixed MCP client executed only inside Pirlo's grant sandbox."""
import base64
import hashlib
import http.client
import json
import os
import re


def unique(pairs):
    if len(dict(pairs)) != len(pairs):
        raise ValueError()
    return dict(pairs)


def require(condition):
    if not condition:
        raise ValueError()


def fingerprint(tool):
    canonical = json.dumps(tool, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(canonical.encode()).hexdigest()


def exchange(config):
    version = "2025-11-25"
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "MCP-Protocol-Version": version, "User-Agent": "Pirlo"}
    prefix = "Bearer " if config.get("scheme") == "bearer" else ""
    headers[config["header"]] = prefix + os.environ[config["variable"]]

    def rpc(method, params, request_id=None):
        envelope = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            envelope["id"] = request_id
        conn = http.client.HTTPSConnection(config["host"], config["port"], timeout=8)
        try:
            conn.request("POST", config["path"], json.dumps(envelope).encode(), headers)
            r = conn.getresponse()
            if request_id is None:
                require(r.status == 202)
                return
            require(r.status == 200 and r.headers.get_content_type() == "application/json")
            raw = r.read(262145)
            require(len(raw) <= 262144)
            reply = json.loads(raw, object_pairs_hook=unique)
            require(reply["jsonrpc"] == "2.0" and type(reply["id"]) is int
                    and reply["id"] == request_id and "error" not in reply)
            if method == "initialize" and "Mcp-Session-Id" in r.headers:
                session = r.headers["Mcp-Session-Id"]
                require(re.fullmatch(r"[!-~]{1,256}", session))
                headers["Mcp-Session-Id"] = session
            return reply["result"]
        finally:
            conn.close()

    init = rpc("initialize", {"protocolVersion": version, "capabilities": {},
               "clientInfo": {"name": "pirlo", "version": "1"}}, 1)
    require(init["protocolVersion"] == version and "tools" in init["capabilities"])
    rpc("notifications/initialized", {})
    tools, params = {}, {}
    for page in range(8):
        result = rpc("tools/list", params, 2 + page)
        for tool in result["tools"]:
            name = tool["name"]
            require(name not in tools and len(tools) < 256)
            tools[name] = tool
        if "nextCursor" not in result:
            break
        cursor = result["nextCursor"]
        require(isinstance(cursor, str) and 0 < len(cursor) <= 1024)
        params = {"cursor": cursor}
    else:
        raise ValueError()
    for rule in config["rules"]:
        require(fingerprint(tools[rule["tool"]]) == rule["fingerprint"])
    if "args" not in config:
        return "verified"
    rule, = config["rules"]
    result = rpc("tools/call", {"name": rule["tool"], "arguments": config["args"]}, 10)
    require(not result.get("isError") and isinstance(result["content"], list))
    texts = []
    for item in result["content"]:
        require(item["type"] == "text" and isinstance(item["text"], str))
        texts.append(item["text"])
    return json.dumps({"untrustedToolText": texts}, ensure_ascii=False)


def run(payload):
    try:
        print(exchange(json.loads(base64.b64decode(payload))))
    except Exception:
        # Do not relay remote errors, session IDs, headers or tool descriptions.
        raise SystemExit(1) from None
