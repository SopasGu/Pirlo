"""Relay OpenClaw's model turns to a real OpenAI-compatible endpoint, unchanged.

The relay listens where the scripted fixture listened (control loopback 18890, forwarded to
the agent). It sets exactly three declared request fields: the model id, the thinking level
and the output-token limit. It never retries, repairs, reorders or substitutes a reply.
It refuses to forward a request that carries a lab secret or offers an unexpected tool.
The endpoint's address and key live only in this process; reports carry the label alone.
"""
import http.client
import json
import os
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

PARENT_TOOLS = {"sessions_spawn", "sessions_yield"}
WORKER_TOOLS = {"pirlo_list_access", "pirlo_request_access", "pirlo_access_status", "pirlo_execute",
                "pirlo_release_access"}
LEVELS = {"off", "low", "high", "xhigh"}
ROLE = re.compile(r"Pirlo role: (parent|front|status)\b")


class Upstream:
    """Where turns go. Built from the environment only; never printed."""

    def __init__(self, url, model, level, max_tokens, key=None, label="model"):
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.query or parts.fragment:
            raise ValueError("PIRLO_MODEL_URL must be an http(s) base URL")
        if os.environ.get("GITHUB_ACTIONS") == "true" and parts.hostname not in ("127.0.0.1", "localhost"):
            raise ValueError("On a GitHub runner the relay accepts only a loopback upstream")
        if level not in LEVELS:
            raise ValueError("PIRLO_MODEL_REASONING must be one of " + ", ".join(sorted(LEVELS)))
        if not (isinstance(max_tokens, int) and 256 <= max_tokens <= 32768):
            raise ValueError("PIRLO_MODEL_MAX_TOKENS must be 256 to 32768")
        self.parts, self.model, self.level, self.max_tokens, self.key, self.label = \
            parts, model, level, max_tokens, key, label
        self.path = parts.path.rstrip("/") + "/chat/completions"

    @classmethod
    def from_env(cls, env=os.environ):
        return cls(env["PIRLO_MODEL_URL"], env["PIRLO_MODEL_ID"], env.get("PIRLO_MODEL_REASONING", "low"),
                   int(env.get("PIRLO_MODEL_MAX_TOKENS", "4096")), env.get("PIRLO_MODEL_KEY") or None,
                   env.get("PIRLO_MODEL_LABEL", "model"))

    def declared(self):
        """What the report may say about the model."""
        return {"label": self.label, "reasoning": self.level, "max_tokens": self.max_tokens}

    def rewrite(self, request):
        """Set the three declared fields. Everything else passes through untouched."""
        out = dict(request)
        out["model"] = self.model
        out.pop("reasoning_effort", None)
        out.pop("chat_template_kwargs", None)
        if self.level == "off":
            out["chat_template_kwargs"] = {"enable_thinking": False}
        else:
            out["reasoning_effort"] = self.level
        out.pop("max_completion_tokens", None)
        out["max_tokens"] = self.max_tokens
        return out

    def connect(self, timeout):
        kind = http.client.HTTPSConnection if self.parts.scheme == "https" else http.client.HTTPConnection
        # A direct connection: no proxy variables apply to the model endpoint.
        return kind(self.parts.hostname, self.parts.port, timeout=timeout)


def role_of(request):
    for message in request.get("messages", []):
        if message.get("role") == "system":
            content = message.get("content")
            text = content if isinstance(content, str) else json.dumps(content)
            match = ROLE.search(text)
            if match:
                return match.group(1)
    return None


def check(request, raw, secrets):
    """Return a refusal reason, or None when the turn may go to the model."""
    if any(s and s.encode() in raw for s in secrets):
        return "secret_in_request"
    names = {t.get("function", {}).get("name") for t in request.get("tools", [])}
    role = role_of(request)
    if role == "parent" and names != PARENT_TOOLS:
        return "unexpected_tools"
    if role in ("front", "status") and names != WORKER_TOOLS:
        return "unexpected_tools"
    if role is None:
        return "unknown_role"
    return None


class Turn:
    """What the report records about one model turn. Never message text."""

    def __init__(self, role):
        self.recorded = False
        self.record = {"role": role, "started": time.time(), "ended": None, "status": None, "finish": None,
                       "usage": None, "tool_calls": 0, "content_chars": 0, "reasoning_chars": 0,
                       "error": None, "refused": None}

    def event(self, data):
        try:
            event = json.loads(data)
        except ValueError:
            self.record["error"] = "malformed_event"
            return
        if not isinstance(event, dict):
            return
        if "error" in event:
            self.record["error"] = "upstream_error_event"
        if isinstance(event.get("usage"), dict):
            usage = event["usage"]
            self.record["usage"] = {k: usage.get(k) for k in ("prompt_tokens", "completion_tokens")}
        for choice in event.get("choices") or []:
            delta = choice.get("delta") or choice.get("message") or {}
            self.record["content_chars"] += len(delta.get("content") or "")
            self.record["reasoning_chars"] += len(delta.get("reasoning_content") or "")
            for call in delta.get("tool_calls") or []:
                if call.get("id") or (call.get("function") or {}).get("name"):
                    self.record["tool_calls"] += 1
            if choice.get("finish_reason"):
                self.record["finish"] = choice["finish_reason"]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def refuse(self, turn, reason, status=400):
        turn.record.update(refused=reason, ended=time.time(), status=status)
        with self.server.lock:
            self.server.turns.append(turn.record)
            self.server.violations.append(reason)
        body = json.dumps({"error": {"message": "Refused by the Pirlo relay", "type": reason}}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        server = self.server
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        turn = Turn(None)
        if self.path.rstrip("/") != "/v1/chat/completions":
            return self.refuse(turn, "unexpected_path", 404)
        try:
            request = json.loads(raw)
            assert isinstance(request, dict) and isinstance(request.get("messages"), list)
        except (ValueError, AssertionError):
            return self.refuse(turn, "malformed_request")
        turn.record["role"] = role_of(request)
        reason = check(request, raw, server.secrets)
        if reason:
            return self.refuse(turn, reason)
        body = json.dumps(server.upstream.rewrite(request)).encode()
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream, application/json"}
        if server.upstream.key:
            headers["Authorization"] = "Bearer " + server.upstream.key
        upstream = server.upstream.connect(server.first_byte_timeout)
        try:
            try:
                upstream.connect()
                # http.client drops its socket reference once a close-delimited response starts.
                sock = upstream.sock
                upstream.request("POST", server.upstream.path, body=body, headers=headers)
                response = upstream.getresponse()
            except (OSError, http.client.HTTPException):
                turn.record["error"] = "upstream_unreachable"
                return self.fail(turn, 502)
            turn.record["status"] = response.status
            self.send_response(response.status)
            kind = response.getheader("Content-Type") or "application/json"
            self.send_header("Content-Type", kind)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            if response.status != 200:
                turn.record["error"] = "upstream_status"
            # Pass every byte through as it arrives. Parse a copy for the record.
            sock.settimeout(server.stall_timeout)
            pending = b""
            try:
                while True:
                    chunk = response.read1(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    if "event-stream" in kind:
                        pending += chunk
                        *lines, pending = pending.split(b"\n")
                        for line in lines:
                            line = line.strip()
                            if line.startswith(b"data:") and line[5:].strip() != b"[DONE]":
                                turn.event(line[5:].strip())
                    else:
                        pending += chunk
            except (TimeoutError, OSError):
                turn.record["error"] = turn.record["error"] or "stall"
            if "event-stream" not in kind and pending:
                turn.event(pending)
        finally:
            upstream.close()
            if not turn.recorded:
                turn.record["ended"] = time.time()
                with server.lock:
                    server.turns.append(turn.record)

    def fail(self, turn, status):
        # Record before replying: a client that has the reply may read the record at once.
        turn.record.update(status=status, ended=time.time())
        with self.server.lock:
            self.server.turns.append(turn.record)
        turn.recorded = True
        body = b'{"error":{"message":"Model endpoint unavailable","type":"upstream_unreachable"}}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Relay(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, upstream, secrets, address=("127.0.0.1", 18890), first_byte_timeout=600, stall_timeout=180):
        super().__init__(address, Handler)
        self.upstream, self.secrets = upstream, [s for s in secrets if s]
        self.first_byte_timeout, self.stall_timeout = first_byte_timeout, stall_timeout
        self.lock = threading.Lock()
        self.turns, self.violations = [], []
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def take(self):
        """The records since the last call: one trial's turns and refusals."""
        with self.lock:
            turns, violations = self.turns, self.violations
            self.turns, self.violations = [], []
        return turns, violations


def probe(upstream):
    """One request to the real model before trial 1. Prints only the stream's field names."""
    connection = upstream.connect(600)
    body = upstream.rewrite({"messages": [{"role": "user", "content": "Reply with the word ready."}], "stream": True})
    headers = {"Content-Type": "application/json"}
    if upstream.key:
        headers["Authorization"] = "Bearer " + upstream.key
    began = time.time()
    connection.request("POST", upstream.path, json.dumps(body), headers)
    response = connection.getresponse()
    fields, turn = set(), Turn("probe")
    for line in response.read().split(b"\n"):
        if line.startswith(b"data:") and line[5:].strip() != b"[DONE]":
            turn.event(line[5:].strip())
            try:
                event = json.loads(line[5:])
            except ValueError:
                continue
            fields |= set(event) | {"delta." + k for c in event.get("choices") or [] for k in (c.get("delta") or {})}
    connection.close()
    r = turn.record
    print(f"Probe: HTTP {response.status} in {time.time() - began:.1f}s; finish {r['finish']}; "
          f"content {r['content_chars']} chars; reasoning {r['reasoning_chars']} chars; usage {r['usage']}; "
          f"stream fields {sorted(fields)}")
    assert response.status == 200 and r["finish"] == "stop" and r["content_chars"] > 0, \
        "The model endpoint did not answer the probe"


if __name__ == "__main__":
    # Home use: python3 tests/openclaw/relay.py probe, with PIRLO_MODEL_* in the environment.
    import sys
    if sys.argv[1:] != ["probe"]:
        raise SystemExit("usage: relay.py probe")
    probe(Upstream.from_env())
