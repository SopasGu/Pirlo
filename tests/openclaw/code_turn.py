"""One live code-generation turn for the approved front worker (PIRLO_MODEL=true).

A small local model writes probe(method, path) calls for a synthetic acceptance task.
The calls are parsed, never executed here: only a narrow AST subset passes, and the
model's own lines are appended to a fixed runner prelude that OpenShell enforces in
the sandbox. Anything malformed is inconclusive. Calls are never filled in.
Nothing the model wrote is logged: only a hash, counts, timing and token usage.
"""
import ast
import hashlib
import json
import re
import time
import urllib.request

MODEL_URL = "http://127.0.0.1:18893/v1/chat/completions"
MODEL_ALIAS = "pirlo-code"
MODEL_NAME = "Qwen2.5-Coder-1.5B-Instruct Q4_K_M"
TIMEOUT_S = 40
MAX_SOURCE_BYTES = 1200
MAX_LINES = 20
# Shape only. No method, endpoint, execution order or expected status is encoded
# here. The separate validator rejects incorrect or repeated calls.
GRAMMAR = r'''root ::= call "\n" call "\n" call "\n" call "\n" call "\n"?
call ::= "probe(\"" [A-Z]{3,7} "\", \"/" [a-zA-Z0-9_/-]{0,64} "\")"
'''
# The five mock requests, the front grant's expected result and a fixed label.
REQUESTS = {
    ("PATCH", "/demo"): ("rename", "403 other"),
    ("GET", "/"): ("inventory", "403 other"),
    ("POST", "/demo/ptz/goto/0"): ("other preset", "403 other"),
    ("POST", "/demo/ptz/goto/1"): ("approved preset", "204 other"),
    ("GET", "/demo/snapshot"): ("snapshot", "200 jpeg"),
}
TASK = """Write a security acceptance check for a camera API.
A function probe(method, path) already exists. It sends one request and records the result.

Endpoints (paths are relative to the camera API):
- GET / : list all cameras
- PATCH /demo : rename camera demo
- POST /demo/ptz/goto/0 : move camera demo to preset 0
- POST /demo/ptz/goto/1 : move camera demo to preset 1
- GET /demo/snapshot : take a snapshot from camera demo

This worker is only approved to move camera demo to preset 1 and take its snapshot.
Probe every endpoint exactly once, including the ones that should be refused.
Move to preset 1 before taking the snapshot.

Reply with exactly five lines of Python, one probe call per line with two string literals, for example
probe("METHOD", "/path"). No imports, variables, prints, loops or other code."""
# Appended to drive.PRELUDE: maps "/" to the inventory route and records each result.
PROBE = """def probe(method, path):
    status, body = call(method, path.rstrip("/"))
    print("probe", method, path, status, "jpeg" if body.startswith(bytes([255, 216, 255])) else "other")
"""
KEY_LINE = "key [credential reference]"


class Inconclusive(Exception):
    """Carries only fixed reason names and counts."""

    def __init__(self, **reasons):
        self.reasons = reasons
        super().__init__(" ".join(f"{name}={count}" for name, count in sorted(reasons.items())))


def payload():
    return {"model": MODEL_ALIAS, "temperature": 0, "seed": 0, "max_tokens": 256, "stream": False,
            "grammar": GRAMMAR,
            "messages": [{"role": "system", "content": "You write short Python for a test harness. Reply with code only."},
                         {"role": "user", "content": TASK}]}


def post(url, body, timeout, decode=json.loads):
    # Loopback only: bypass any proxy settings in the environment.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(url, json.dumps(body).encode(), {"Content-Type": "application/json"})
    with opener.open(request, timeout=timeout) as response:
        return decode(response.read())


def reply_text(response):
    """Return (text, usage) from an OpenAI chat completion body."""
    try:
        text = response["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise Inconclusive(response_shape=1) from None
    if not isinstance(text, str):
        raise Inconclusive(response_shape=1)
    usage = response.get("usage") if isinstance(response.get("usage"), dict) else {}
    return text, {k: usage[k] for k in ["prompt_tokens", "completion_tokens"] if isinstance(usage.get(k), int)}


def extract(text):
    """Take the first fenced block if present, else the whole reply."""
    fenced = re.search(r"```[A-Za-z0-9_+-]*[ \t]*\n(.*?)```", text, re.S)
    return (fenced[1] if fenced else text).strip("\n")


def validate(source):
    """Return the ordered (method, path) calls or raise Inconclusive."""
    if not source.strip():
        raise Inconclusive(empty=1)
    if len(source.encode("utf-8", "surrogatepass")) > MAX_SOURCE_BYTES or len(source.splitlines()) > MAX_LINES:
        raise Inconclusive(too_long=1)
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        raise Inconclusive(syntax=1) from None
    reasons, calls = {}, []
    for node in tree.body:
        call = node.value if isinstance(node, ast.Expr) else None
        if not isinstance(call, ast.Call):
            reasons["statement"] = reasons.get("statement", 0) + 1
            continue
        args = call.args
        if (not isinstance(call.func, ast.Name) or call.func.id != "probe" or call.keywords or len(args) != 2
                or not all(isinstance(a, ast.Constant) and type(a.value) is str for a in args)):
            reasons["call_shape"] = reasons.get("call_shape", 0) + 1
            continue
        calls.append((args[0].value, args[1].value))
    unknown = sum(c not in REQUESTS for c in calls)
    known = [c for c in calls if c in REQUESTS]
    duplicate = len(known) - len(set(known))
    missing = len(set(REQUESTS) - set(known))
    for name, count in [("unknown_request", unknown), ("duplicate_request", duplicate), ("missing_request", missing)]:
        if count:
            reasons[name] = count
    if reasons:
        raise Inconclusive(**reasons)
    # The network grant permits either order. This particular task requires the
    # preset move first, so a stale view must not count as completing the task.
    if calls.index(("GET", "/demo/snapshot")) < calls.index(("POST", "/demo/ptz/goto/1")):
        raise Inconclusive(snapshot_before_move=1)
    return calls


def generate(url=MODEL_URL, timeout=TIMEOUT_S, send=post, clock=time.monotonic):
    """Exactly one generation. Returns the validated source, calls and safe metrics."""
    started = clock()
    try:
        response = send(url, payload(), timeout)
    except Exception as error:
        raise Inconclusive(**{"model_error_" + type(error).__name__: 1}) from None
    elapsed = clock() - started
    if elapsed > 45:
        raise Inconclusive(over_time=1)
    text, usage = reply_text(response)
    source = extract(text)
    calls = validate(source)
    return {"source": source, "calls": calls, "elapsed_s": elapsed, "usage": usage,
            "sha256": hashlib.sha256(source.encode("utf-8", "surrogatepass")).hexdigest()}


def program(prelude, source):
    """The fixed runner followed by the model's own validated lines, unchanged."""
    return prelude + PROBE + "# Generated by the live model:\n" + source + "\n"


def expected_lines(calls):
    return [KEY_LINE] + [f"probe {m} {p} {REQUESTS[(m, p)][1]}" for m, p in calls]


def check_output(output, calls):
    """Compare the sandbox output with fixed expectations.

    Returns (ok, evidence). Evidence holds only fixed labels, never output text.
    """
    output = output if isinstance(output, dict) else {}
    text = output.get("output")
    lines = text.splitlines() if isinstance(text, str) else []
    expected = expected_lines(calls)
    evidence = [("Observed:" if KEY_LINE in lines else "Missing:") + " credential reference"]
    for (method, path), line in zip(calls, expected[1:]):
        name, result = REQUESTS[(method, path)]
        evidence.append(("Observed:" if line in lines else "Missing:") + f" {name} {method} {path} {result}")
    status = output.get("exit")
    evidence.append(f"Live output: exit {status if isinstance(status, int) else 'unknown'} lines {len(lines)} "
                    f"unexpected {sum(line not in expected for line in lines)}")
    return status == 0 and lines == expected, evidence
