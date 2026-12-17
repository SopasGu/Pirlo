"""One native OpenAI tool call from the local model, strictly checked.

The caller's tool array and messages go to llama-server (--jinja) unchanged, with
tool_choice "required" and no tool forced by name and no label grammar. Exactly one
well-formed call to a known Pirlo tool is accepted. Nothing is repaired or retried.
Failures raise code_turn.Inconclusive with fixed reason names only. No model
output, exception text, grant, message or code is printed or put in a reason.
"""
import json
import re
import time
from urllib.error import HTTPError

from code_turn import MODEL_ALIAS, MODEL_URL, Inconclusive, post

TIMEOUT_S = 45
MAX_TOKENS = 192  # One function envelope, a UUID and five short probe calls.
CODE_LIMIT = 8192  # UTF-16 code units, as in openclaw/index.js and the controller.
ARGUMENTS = {
    "pirlo_list_access": (),
    "pirlo_request_access": (),
    "pirlo_access_status": ("grantId",),
    "pirlo_execute": ("grantId", "code"),
    "pirlo_release_access": ("grantId",),
}
GRANT = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")


def fail(reason):
    raise Inconclusive(**{reason: 1})


def check_tools(tools):
    """Exactly the five Pirlo function schemas, each once, with their real argument names."""
    if not isinstance(tools, list) or len(tools) != len(ARGUMENTS):
        fail("tools_invalid")
    names = []
    for tool in tools:
        function = tool.get("function") if isinstance(tool, dict) else None
        if not isinstance(tool, dict) or tool.get("type") != "function" or not isinstance(function, dict):
            fail("tools_invalid")
        name, parameters = function.get("name"), function.get("parameters")
        if not isinstance(name, str) or name not in ARGUMENTS or not isinstance(parameters, dict) or parameters.get("type") != "object":
            fail("tools_invalid")
        properties = parameters.get("properties", {})
        if (not isinstance(properties, dict) or set(properties) != set(ARGUMENTS[name])
                or any(not isinstance(p, dict) or p.get("type") != "string" for p in properties.values())):
            fail("tools_invalid")
        names.append(name)
    if sorted(names) != sorted(ARGUMENTS):
        fail("tools_invalid")


def payload(tools, messages):
    return {"model": MODEL_ALIAS, "messages": messages, "tools": tools, "tool_choice": "required",
            "parallel_tool_calls": False, "temperature": 0, "seed": 0, "max_tokens": MAX_TOKENS, "stream": False}


def _pairs(pairs):
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError
    return dict(pairs)


def _constant(_):
    raise ValueError  # NaN, Infinity and -Infinity are not JSON.


def strict_json(raw):
    return json.loads(raw, object_pairs_hook=_pairs, parse_constant=_constant)


def native_post(url, body, timeout):
    return post(url, body, timeout, decode=strict_json)


def parse_arguments(text):
    """llama.cpp b8231 emits an object for non-streamed replies. Also accept serialized JSON."""
    if isinstance(text, dict):
        return text
    if not isinstance(text, str):
        fail("arguments_invalid")
    try:
        arguments = strict_json(text)
    except (ValueError, RecursionError):
        raise Inconclusive(arguments_invalid=1) from None
    if not isinstance(arguments, dict):
        fail("arguments_invalid")
    return arguments


def check_arguments(name, arguments):
    if not isinstance(name, str) or name not in ARGUMENTS:
        fail("unknown_tool")
    if not isinstance(arguments, dict):
        fail("arguments_invalid")
    expected = set(ARGUMENTS[name])
    if set(arguments) - expected:
        fail("unexpected_argument")
    if expected - set(arguments):
        fail("missing_argument")
    if any(type(value) is not str for value in arguments.values()):
        fail("wrong_type")
    if "grantId" in arguments and not GRANT.fullmatch(arguments["grantId"]):
        fail("grant_invalid")
    if "code" in arguments and len(arguments["code"].encode("utf-16-le", "surrogatepass")) // 2 > CODE_LIMIT:
        fail("code_too_long")


def parse(response):
    """Return (name, arguments, usage) from one chat completion body."""
    if not isinstance(response, dict) or not isinstance(response.get("choices"), list) or len(response["choices"]) != 1:
        fail("response_shape")
    try:
        choice = response["choices"][0]
        message = choice["message"]
    except (KeyError, IndexError, TypeError):
        raise Inconclusive(response_shape=1) from None
    if not isinstance(choice, dict) or not isinstance(message, dict):
        fail("response_shape")
    if choice.get("finish_reason") == "length":
        fail("truncated")
    if choice.get("finish_reason") not in ("tool_calls", "stop"):
        fail("response_shape")
    calls = message.get("tool_calls")
    if calls is None or calls == []:
        fail("no_tool_call")
    if not isinstance(calls, list):
        fail("response_shape")
    if len(calls) > 1:
        fail("multiple_tool_calls")
    call = calls[0]
    function = call.get("function") if isinstance(call, dict) else None
    if not isinstance(call, dict) or call.get("type") != "function" or not isinstance(function, dict):
        fail("response_shape")
    name = function.get("name")
    if not isinstance(name, str):
        fail("response_shape")
    if not isinstance(name, str) or name not in ARGUMENTS:
        fail("unknown_tool")
    raw = function.get("arguments")
    try:
        arguments = parse_arguments(raw)
    except Inconclusive:
        # Log shape only. Never include model text, keys, IDs or code.
        print(f"Native argument shape: tool={name} type={type(raw).__name__} "
              f"length={len(raw) if isinstance(raw, (dict, str, list)) else 0} "
              f"opens_object={isinstance(raw, str) and raw.lstrip().startswith('{')} "
              f"closes_object={isinstance(raw, str) and raw.rstrip().endswith('}')}", flush=True)
        raise
    check_arguments(name, arguments)
    usage = response.get("usage") if isinstance(response.get("usage"), dict) else {}
    usage = {k: usage[k] for k in ["prompt_tokens", "completion_tokens"] if type(usage.get(k)) is int}
    return name, arguments, usage


def infer(tools, messages, send=native_post, timeout=TIMEOUT_S, url=MODEL_URL, clock=time.monotonic):
    """Exactly one generation and one strictly checked tool call."""
    check_tools(tools)
    if not isinstance(messages, list) or not messages or not all(isinstance(m, dict) for m in messages):
        fail("messages_invalid")
    started = clock()
    try:
        response = send(url, payload(tools, messages), timeout)
    except HTTPError as error:
        # Response bodies may include model text or grant IDs.
        raise Inconclusive(model_http_status=error.code) from None
    except ValueError:
        raise Inconclusive(model_json_error=1) from None
    except TimeoutError:
        raise Inconclusive(over_time=1) from None
    except Exception:
        raise Inconclusive(model_error=1) from None
    elapsed = clock() - started
    if elapsed > timeout:
        fail("over_time")
    name, arguments, usage = parse(response)
    return {"name": name, "arguments": arguments, "elapsed_s": elapsed, "usage": usage}


def validate_call(turn, expected, grant=None):
    """Require the expected tool and, where it takes one, exactly the bound grant. Never edits the call."""
    if not isinstance(expected, str) or expected not in ARGUMENTS:
        fail("expected_invalid")
    if not isinstance(turn, dict):
        fail("response_shape")
    name, arguments = turn.get("name"), turn.get("arguments")
    check_arguments(name, arguments)
    if name != expected:
        fail("wrong_tool")
    if "grantId" in ARGUMENTS[expected]:
        if not isinstance(grant, str) or not GRANT.fullmatch(grant):
            fail("grant_unbound")
        if arguments["grantId"] != grant:
            fail("cross_grant")
    return turn
