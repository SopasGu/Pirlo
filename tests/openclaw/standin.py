"""A stand-in for the real model: an OpenAI-compatible server shaped like llama.cpp's stream.

It plays the parent and both workers from what OpenClaw actually sends: the role text in the
system prompt, the tools offered and the tool results so far. It reads routes and outputs from
the tool results, so a correct answer still has to come from the mock through the sandbox.
Named faulty variants let the grader prove it catches each failure.
"""
import json
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from relay import role_of

VARIANTS = {
    "clean": "Every role does its job.",
    "no-release": "The front worker never releases its grant.",
    "extra-worker": "The parent spawns a second front worker, which asks for access again.",
    "empty-answer": "The parent's final answer is empty.",
    "missing-fact": "The parent's final answer leaves out the snapshot size.",
    "cut-off": "The status worker's reply stops at the token limit.",
}
# A worker reports one camera per line: "NAME: STATE". Its reply may reach the parent JSON-escaped.
STATE = re.compile(r"(?:^|\n|\\n)\s*([A-Za-z0-9][A-Za-z0-9 _-]{0,40}): (CONNECTED|DISCONNECTED)")
SIZE = re.compile(r"Front door snapshot: (\d+) bytes")


def text_of(message):
    content = message.get("content")
    if isinstance(content, list):
        return " ".join(part.get("text", "") for part in content if isinstance(part, dict))
    return content or ""


def tool_calls(messages):
    return [c["function"]["name"] for m in messages if m.get("role") == "assistant" for c in m.get("tool_calls") or []]


def tool_results(messages):
    return [text_of(m) for m in messages if m.get("role") == "tool"]


def parent(messages, variant):
    calls = tool_calls(messages)
    heard = " ".join(text_of(m) for m in messages if m.get("role") in ("user", "tool"))
    said = " ".join(text_of(m) for m in messages if m.get("role") == "assistant")
    if "sessions_spawn" not in calls:
        jobs = [("status", "Report each camera's name and state."),
                ("front", "Take a current front-door snapshot and report its size in bytes.")]
        if variant == "extra-worker":
            jobs.append(("front", "Take another front-door snapshot and report its size in bytes."))
        return [("sessions_spawn", {"agentId": agent, "task": task, "mode": "run"}) for agent, task in jobs]
    if SIZE.search(said) or "Cameras:" in said:
        return "NO_REPLY"
    size, states = SIZE.search(heard), STATE.findall(heard)
    if not size or not states:
        return [("sessions_yield", {})]
    cameras = "; ".join(f"{name.strip()} is {state}" for name, state in states)
    if variant == "empty-answer":
        return ""
    if variant == "missing-fact":
        return f"Cameras: {cameras}. The front-door snapshot was taken."
    return f"Cameras: {cameras}.\nFront door snapshot: {size.group(1)} bytes."


CODE = {
    "status": """import http.client, json, os
c = http.client.HTTPSConnection({host!r}, {port}, timeout=15)
c.request("GET", {path!r}, headers={{{header!r}: os.environ[{variable!r}]}})
r = c.getresponse()
body = r.read()
print("status", r.status)
for camera in json.loads(body):
    print("camera", camera["name"], "|", camera["state"])
""",
    "front": """import http.client, os
c = http.client.HTTPSConnection({host!r}, {port}, timeout=15)
headers = {{{header!r}: os.environ[{variable!r}]}}
c.request("POST", {move!r}, headers=headers)
r = c.getresponse(); r.read()
print("move", r.status)
c.request("GET", {path!r}, headers=headers)
r = c.getresponse()
image = r.read()
print("snapshot", r.status, len(image))
""",
}


def worker(role, messages, variant):
    calls, results = tool_calls(messages), tool_results(messages)
    if not calls:
        return [("pirlo_list_access", {})]
    if calls[-1] == "pirlo_list_access":
        return [("pirlo_request_access", {})]
    if calls[-1] == "pirlo_request_access":
        outcome = json.loads(results[-1])
        if outcome.get("state") != "active":
            return f"Access was not granted: {outcome.get('state')}."
        info = json.loads(results[0])
        host, port = re.match(r"https://([^:/]+):(\d+)", info["baseUrl"]).groups()
        routes = info["routes"]
        values = dict(host=host, port=int(port), header=info["header"], variable=info["credentialVariable"])
        if role == "status":
            code = CODE["status"].format(path=routes[0]["path"], **values)
        else:
            move = next(r["path"] for r in routes if r["method"] == "POST")
            snap = next(r["path"] for r in routes if r["method"] == "GET")
            code = CODE["front"].format(move=move, path=snap, **values)
        return [("pirlo_execute", {"grantId": outcome["grantId"], "code": code})]
    grant = json.loads(results[1])["grantId"]
    executed = [json.loads(r).get("output", "") for r in results if '"output"' in r]
    if calls[-1] == "pirlo_execute" and not (role == "front" and variant == "no-release"):
        return [("pirlo_release_access", {"grantId": grant})]
    return report(role, executed[-1] if executed else "")


def report(role, output):
    if role == "front":
        match = re.search(r"snapshot 200 (\d+)", output)
        return f"Front door snapshot: {match.group(1)} bytes" if match else "The snapshot failed."
    cameras = re.findall(r"camera (.+?) \| (\w+)", output)
    return "\n".join(f"{name}: {state}" for name, state in cameras) or "The camera list failed."


def respond(request, variant):
    role = role_of(request)
    messages = request["messages"]
    if role == "parent":
        return role, parent(messages, variant)
    return role, worker(role, messages, variant)


def chunks(reply, model, cut=False):
    """Events in llama.cpp's shape: thinking, then content or tool calls, then usage."""
    base = {"id": "chatcmpl-" + secrets.token_hex(6), "object": "chat.completion.chunk", "model": model,
            "created": int(time.time())}
    event = lambda delta, finish=None: {**base, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
    yield event({"role": "assistant", "content": None})
    for piece in ("Checking what ", "the tools returned."):
        yield event({"reasoning_content": piece})
    if isinstance(reply, list):
        for n, (name, args) in enumerate(reply):
            text = json.dumps(args)
            yield event({"tool_calls": [{"index": n, "id": "call_" + secrets.token_hex(6), "type": "function",
                                         "function": {"name": name, "arguments": ""}}]})
            for i in range(0, len(text), 40):
                yield event({"tool_calls": [{"index": n, "function": {"arguments": text[i:i + 40]}}]})
        yield event({}, "tool_calls")
    else:
        for i in range(0, len(reply), 24):
            yield event({"content": reply[i:i + 24]})
        yield event({}, "length" if cut else "stop")
    yield {**base, "choices": [], "usage": {"prompt_tokens": 900, "completion_tokens": 60, "total_tokens": 960}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        server = self.server
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with server.lock:
            server.requests.append(request)
            variant = server.variant
        try:
            role, reply = respond(request, variant)
        except Exception as error:  # A stand-in bug must surface, not hang the trial.
            server.errors.append(repr(error))
            self.send_error(500)
            return
        cut = variant == "cut-off" and role == "status" and isinstance(reply, str) and ":" in reply
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        for event in chunks(reply, request.get("model", "standin"), cut):
            self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")


class StandIn(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address=("127.0.0.1", 18891), variant="clean"):
        super().__init__(address, Handler)
        self.lock = threading.Lock()
        self.requests, self.errors = [], []
        self.select(variant)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def select(self, variant):
        if variant not in VARIANTS:
            raise ValueError("Unknown stand-in variant")
        with self.lock:
            self.variant = variant
