"""Native discovery and request calls from OpenClaw's own conversation (PIRLO_CHOICES=history).

The front worker's messages and tool array arrive from OpenClaw and go to the local
model unchanged. No fixture task, summary or rewritten role is added. Only the
scripted parent's delegation text is ours, and it names no tool or order. Discovery
and the access request use this path. The reply must be the expected Pirlo call with
no arguments. Anything else is inconclusive, with nothing substituted or retried.
Only counts, sizes and roles are printed, never message text.
"""
import json

import native_call
from code_turn import Inconclusive

# Before approval no grant clock runs. A cold prompt of about 3,000 tokens on two CPU threads.
TIMEOUT_S = 150
MAX_MESSAGES = 16
MAX_BYTES = 32_768
ROLES = {"system", "developer", "user", "assistant", "tool"}
EXPECTED = {"start": "pirlo_list_access", "listed": "pirlo_request_access"}
# Written by the scripted parent. The WORKER marker routes fixture turns.
DELEGATION = {
    "front": "Get a current snapshot from the front door camera so I can see whether a package has arrived. "
             "Camera access needs the owner's approval through Pirlo.",
    "status": "Report whether the front door camera is connected. "
              "Camera access needs the owner's approval through Pirlo.",
}


def fail(reason):
    raise Inconclusive(**{reason: 1})


def delegation(role, job):
    return f"WORKER_{role} job {job}. {DELEGATION[role]}"


def text_only(content):
    if isinstance(content, str):
        return True
    return isinstance(content, list) and all(
        isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)
        for part in content)


def tool_names(message):
    calls = message.get("tool_calls") or []
    if not isinstance(calls, list):
        fail("history_invalid")
    names = []
    for call in calls:
        function = call.get("function") if isinstance(call, dict) else None
        if not isinstance(function, dict) or not isinstance(function.get("name"), str):
            fail("history_invalid")
        names.append(function["name"])
    return names


def check_history(messages, observation):
    """Bounded, text-only, and at the stage the observation claims. Returns the UTF-8 size."""
    if not isinstance(messages, list) or not 1 <= len(messages) <= MAX_MESSAGES:
        fail("history_invalid")
    calls, results = [], 0
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in ROLES:
            fail("history_invalid")
        content = message.get("content")
        if content is None and message["role"] != "assistant":
            fail("history_invalid")
        if content is not None and not text_only(content):
            fail("history_content")
        if message["role"] == "assistant":
            calls += tool_names(message)
        results += message["role"] == "tool"
    if not any(m["role"] == "user" for m in messages):
        fail("history_invalid")
    expected = [] if observation == "start" else ["pirlo_list_access"]
    if calls != expected or results != len(expected):
        fail("history_stage")
    size = len(json.dumps(messages).encode())
    if size > MAX_BYTES:
        fail("history_too_large")
    return size


def propose(tools, messages, facts, infer=native_call.infer):
    observation = facts.get("observation") if isinstance(facts, dict) else None
    if observation not in EXPECTED:
        fail("unsupported_stage")
    size = check_history(messages, observation)
    turn = infer(tools, messages, timeout=TIMEOUT_S)
    usage = " ".join(f"{k}={v}" for k, v in turn["usage"].items())
    roles = ",".join(m["role"] for m in messages)
    print(f"History call: {observation} selected={turn['name']} elapsed_s={turn['elapsed_s']:.2f} "
          f"messages={len(messages)} message_bytes={size} roles={roles} {usage}", flush=True)
    native_call.validate_call(turn, EXPECTED[observation])
    return turn
