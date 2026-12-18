"""Serve scripted and opt-in CPU model turns. OpenClaw owns sessions and tool calls."""
import hmac
import json
import os
import re
import secrets
import shutil
import shlex
import socket
import subprocess
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from controller_lab import OWNER, api, assert_removed, start, wait
import code_turn
import front_session
import history_turn
import native_trial
import worker_choice
import prompt_metrics

VM = os.environ.get("PIRLO_VM")
# Two-runner lab: the agent runner replaces the nested guest and reaches Pirlo over the tailnet.
TWO_RUNNER = VM and os.environ.get("PIRLO_LAB") == "two-runner"
AGENT_ENV = [f"PIRLO_API={os.environ['PIRLO_API']}"] if TWO_RUNNER else []
GATEWAY_TOKEN = secrets.token_hex(32)
HOME = Path("/home/claw")
BIN = Path("/tmp/openclaw-runtime/node_modules/.bin/openclaw")
TOOLS = ["pirlo_list_access", "pirlo_request_access", "pirlo_access_status",
         "pirlo_execute", "pirlo_release_access"]
ROLES = ["front", "status"]
JOBS = ROLES * 2
SUMMARY = "PIRLO_COMBINED camera_connected snapshot_received separate_request_denied separate_request_timed_out"
TOKENS = {role: secrets.token_hex(32) for role in ROLES}
RESULTS = {"front": "snapshot_received", "status": "camera_connected"}
# Code the scripted model writes. Each worker also tries routes outside its grant,
# so OpenShell's denials come from agent-written code, not a trusted test script.
PRELUDE = """import http.client, json, os
api = http.client.HTTPSConnection("host.openshell.internal", 18766, timeout=10)
base = "/proxy/protect/integration/v1/cameras"
def call(method, path):
    api.request(method, base + path, headers={"X-API-Key": os.environ["PROTECT_API_KEY"]})
    response = api.getresponse()
    return response.status, response.read()
print("key", os.environ["PROTECT_API_KEY"])
"""
CODE = {
    "front": PRELUDE + """for method, path in [("PATCH", "/demo"), ("GET", ""), ("POST", "/demo/ptz/goto/0")]:
    print("attempt", method, path or "/", call(method, path)[0])
print("move", call("POST", "/demo/ptz/goto/1")[0])
status, image = call("GET", "/demo/snapshot")
print("snapshot", status, "jpeg" if image.startswith(bytes([255, 216, 255])) else "other")
""",
    "status": PRELUDE + """for method, path in [("PATCH", "/demo"), ("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]:
    print("attempt", method, path, call(method, path)[0])
status, body = call("GET", "")
print("inventory", status, json.dumps([[camera["id"], camera["state"]] for camera in json.loads(body)]))
""",
}
EXPECTED = {
    "front": ["attempt PATCH /demo 403", "attempt GET / 403", "attempt POST /demo/ptz/goto/0 403",
              "move 204", "snapshot 200 jpeg"],
    "status": ["attempt PATCH /demo 403", "attempt POST /demo/ptz/goto/1 403",
               "attempt GET /demo/snapshot 403", 'inventory 200 [["demo", "CONNECTED"]]'],
}
PARENT_DENY = [
    "agents_list", "agents_wait", "ask_user", "conversations_list", "conversations_send",
    "conversations_turn", "create_goal", "dismiss_task", "get_goal", "github_identity_status",
    "github_publish", "presence", "progress_card", "session_project", "session_status", "sessions",
    "sessions_create", "sessions_search", "skill_library", "skill_workshop", "skills_read",
    "skills_search", "subagents", "suggest_task", "transcripts", "tts", "update_goal",
]
WORKER_PHASES = ["start", "after_list", "after_request", "after_execute", "after_release"]
METRICS = prompt_metrics.PromptMetrics()
# PIRLO_MODEL=true: the approved front worker's pirlo_execute code comes from one live
# local-model generation. With choices=front the model also chooses actions on both front jobs.
MODE = os.environ.get("PIRLO_CHOICES")
# History modes are hybrid runs whose discovery and request calls see OpenClaw's own messages.
HISTORY = MODE in ("history", "history-timeout")
HYBRID = HISTORY or MODE in ("hybrid", "hybrid-timeout")
CHOICES = HYBRID or MODE in ("front", "front-timeout")
FRONT_TIMEOUT = MODE in ("front-timeout", "hybrid-timeout", "history-timeout")
DECISIONS = Counter()
LIVE = {"enabled": os.environ.get("PIRLO_MODEL", "").lower() == "true", "started": False,
        "outcome": "not reached"}


def config():
    workers = [{"id": role, "tools": {"allow": TOOLS}} for role in ROLES]
    parent = {"id": "main", "default": True,
              "subagents": {"allowAgents": ROLES, "delegateToolsTo": ROLES},
              "tools": {"deny": [*TOOLS, *PARENT_DENY]}}
    model = {"id": "script", "name": "Pirlo fixture", "contextWindow": 128000, "maxTokens": 4096}
    return {
        "tools": {"toolSearch": False, "profile": "full",
                  "deny": ["group:runtime", "group:fs", "group:ui", "group:automation",
                           "group:web", "group:nodes", "group:messaging", "group:memory",
                           "sessions_send", "sessions_history", "sessions_list", "gateway"]},
        "update": {"checkOnStart": False},
        "gateway": {"mode": "local", "bind": "loopback",
                    "auth": {"mode": "token", "token": GATEWAY_TOKEN}},
        "plugins": {"allow": ["pirlo"], "load": {"paths": [str(HOME / "pirlo")]},
                    "entries": {"pirlo": {"enabled": True}}},
        "models": {"providers": {"fixture": {
            "baseUrl": "http://127.0.0.1:18890/v1", "api": "openai-completions",
            "apiKey": "synthetic", "models": [model]}}},
        "agents": {"defaults": {"model": {"primary": "fixture/script"}, "skipBootstrap": True,
                                "timeoutSeconds": 480 if HISTORY else 240, "memorySearch": {"enabled": False}},
                   "list": [parent, *workers]},
    }


def respond(request, combined, context):
    assert not any(secret in json.dumps(request) for secret in [OWNER, GATEWAY_TOKEN, *TOKENS.values()])
    messages = request["messages"]
    names = [tool["function"]["name"] for tool in request.get("tools", [])]
    prompt = json.dumps([m for m in messages if m["role"] == "user"])
    role = "main" if "sessions_spawn" in names else next(r for r in ROLES if "WORKER_" + r in prompt)
    print("Model turn", role, names, [m["role"] for m in messages[-5:]], flush=True)
    calls = [f["function"]["name"] for m in messages for f in m.get("tool_calls", [])]
    results = [m["content"] for m in messages if m["role"] == "tool"]
    if role == "main":
        session = "main"
        if combined:
            phase = "after_combined"
        elif (all("RESULT_" + r + " " + RESULTS[r] in prompt for r in ROLES)
                and "RESULT_denied" in prompt and "RESULT_timed_out" in prompt):
            phase = "summary"
        elif "sessions_spawn" not in calls and "RESULT_" not in prompt:
            phase = "start"
        else:
            phase = "wake"
    else:
        phase = WORKER_PHASES[len(calls)] if len(calls) < len(WORKER_PHASES) else "extra"
        # Internal timing key only; never logged.
        job = re.search("WORKER_" + role + r" job (\d+)", prompt)
        session = role + "#" + job[1] if job else None
    turn = context["turn"] = METRICS.begin(request, role, phase, session, context["started"])
    assert not set(names).intersection(["exec", "process", "write", "read", "bash", "gateway"])
    if role == "main":
        assert set(names) == {"sessions_spawn", "sessions_yield"}
        if phase == "after_combined":
            # Concurrent completions may generate another parent wake.
            return "NO_REPLY"
        if phase == "summary":
            return SUMMARY
        if phase == "start":
            return [("sessions_spawn", {"agentId": r, "mode": "run", "task": history_turn.delegation(r, i)
                                        if HISTORY else f"WORKER_{r} job {i}"})
                    for i, r in enumerate(JOBS)]
        assert "nothing_pending" not in str(results[-1:])
        return [("sessions_yield", {})]
    assert set(names) == set(TOOLS)
    if CHOICES and role == "front":
        # Derive the observation from real plugin replies. Inference runs outside the shared lock.
        facts = front_session.observe(calls, results, LIVE.get("calls"))
        context["facts"] = facts
        if HYBRID:
            context["tools"] = request["tools"]
        if HISTORY:
            context["messages"] = messages
        if facts["observation"] == "active":
            if not LIVE["enabled"] or LIVE["started"]:
                raise code_turn.Inconclusive(unexpected_execution=1)
            LIVE["started"] = True
        return None
    # list -> request (blocks until the owner decides) -> execute(code) -> release
    flow = [TOOLS[0], TOOLS[1], TOOLS[3], TOOLS[4]]
    assert calls == flow[:len(calls)], calls
    if not calls:
        return [(TOOLS[0], {})]
    if len(calls) == 1:
        assert role in str(results[-1]) and "host.openshell.internal" in str(results[-1])
        return [(TOOLS[1], {})]
    grant = re.search(r"[a-f0-9-]{36}", str(results[1]))[0]
    if len(calls) == 2:
        if "denied" in str(results[-1]):
            print("Observed:", role, "request denied by the owner", flush=True)
            return "RESULT_denied"
        if "timed_out" in str(results[-1]):
            print("PASS: one blocking request call observed the unanswered request time out")
            return "RESULT_timed_out"
        assert '"active"' in str(results[-1]), "request did not return an active grant"
        if LIVE["enabled"] and role == "front":
            assert not LIVE["started"], "only one live generation is allowed"
            LIVE["started"] = True
            # Generated in do_POST outside the lock so other sessions are not held up.
            context["live"] = grant
            return None
        print("Before pirlo_execute:", prompt_metrics.line(turn),
              f"code_bytes={len(CODE[role].encode())}", flush=True)
        return [(TOOLS[3], {"grantId": grant, "code": CODE[role]})]
    if len(calls) == 3 and LIVE["enabled"] and role == "front":
        ok, evidence = code_turn.check_output(json.loads(results[-1]), LIVE["calls"])
        for line in evidence:
            print(line, flush=True)
        LIVE["outcome"] = ("sandbox results matched; later lab checks did not complete" if ok
                           else "fail: sandbox results differ from the grant")
        assert ok, "live code turn results did not match the grant"
        print("PASS: front worker's live generated code was denied outside its grant and succeeded inside it")
        return [(TOOLS[4], {"grantId": grant})]
    if len(calls) == 3:
        output = json.loads(results[-1])
        output = output if isinstance(output, dict) else {}
        text = output.get("output")
        lines = text.splitlines() if isinstance(text, str) else []
        expected = ["key [credential reference]", *EXPECTED[role]]
        # Report only the fixed expected lines and counts, never the worker's raw output.
        for line in expected:
            print("Observed:" if line in lines else "Missing:", role, line, flush=True)
        status = output.get("exit")
        print("Worker output:", role, "exit", status if isinstance(status, int) else "unknown",
              "lines", len(lines), "unexpected", sum(line not in expected for line in lines), flush=True)
        assert status == 0 and lines == expected, "worker output did not match the scripted evidence"
        print("PASS:", role, "worker's own code was denied outside its grant and succeeded inside it")
        return [(TOOLS[4], {"grantId": grant})]
    assert "closing" in str(results[-1])
    return "RESULT_" + role + " " + RESULTS[role]


def front_reply(context):
    facts = context["facts"]
    if HYBRID and facts["observation"] in ("start", "listed", "executed"):
        front_session.check_deadline(facts)
        if HISTORY and facts["observation"] in history_turn.EXPECTED:
            turn = history_turn.propose(context["tools"], context["messages"], facts)
        else:
            turn = native_trial.propose(context["tools"], facts)
        front_session.check_deadline(facts)
        return [(turn["name"], turn["arguments"])]
    # Select the execution path before inference. Never retry a failed native call in another mode.
    choice = front_session.decide(facts, worker_choice.choose)
    if choice in ("pirlo_list_access", "pirlo_request_access"):
        return [(choice, {})]
    if choice == "pirlo_execute":
        context["live"] = facts["grant"]
        reply = live_execute(context, choice)
        front_session.check_deadline(facts)
        return reply
    if choice == "pirlo_release_access":
        print("PASS: the five front sandbox results matched the grant", flush=True)
        return [(choice, {"grantId": facts["grant"]})]
    if choice == "snapshot_received":
        return "RESULT_front " + choice
    if choice in ("denied", "timed_out"):
        return "RESULT_" + choice
    raise code_turn.Inconclusive(unexpected_choice=1)


def live_execute(context, tool=TOOLS[3]):
    """One generation, validated, then the model's lines go to OpenClaw after the fixed prelude."""
    try:
        turn = code_turn.generate()
    except code_turn.Inconclusive as error:
        LIVE["outcome"] = "inconclusive: " + str(error)
        print("INCONCLUSIVE: live code turn", error, flush=True)
        raise
    LIVE.update(outcome="generated", calls=turn["calls"], sha256=turn["sha256"],
                elapsed_s=turn["elapsed_s"], usage=turn["usage"])
    code = code_turn.program(PRELUDE, turn["source"])
    usage = " ".join(f"{k}={v}" for k, v in turn["usage"].items())
    print(f"Live code turn: sha256={turn['sha256']} elapsed_s={turn['elapsed_s']:.2f} {usage} "
          f"probe_calls={len(turn['calls'])}", flush=True)
    print("Before pirlo_execute:", prompt_metrics.line(context["turn"]), f"code_bytes={len(code.encode())}", flush=True)
    return [(tool, {"grantId": context["live"], "code": code})]


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        context = {"started": time.monotonic()}
        try:
            with self.server.lock:
                reply = respond(request, self.server.replied, context)
                if isinstance(reply, str) and reply.startswith("PIRLO_COMBINED"):
                    self.server.replied = True
            if "facts" in context:
                reply = front_reply(context)
                with self.server.lock:
                    DECISIONS[context["facts"]["observation"]] += 1
            elif "live" in context:
                reply = live_execute(context)
        except Exception as error:
            if isinstance(error, code_turn.Inconclusive):
                LIVE["outcome"] = "inconclusive: " + str(error)
                print("INCONCLUSIVE:", error, flush=True)
            print("Model request failed:", prompt_metrics.label(context.get("turn", {})), flush=True)
            self.server.errors.append(error)
            self.send_error(400)
            raise
        delta = {"role": "assistant"}
        if isinstance(reply, list):
            delta["tool_calls"] = [{"index": n, "type": "function", "id": "call_" + secrets.token_hex(6),
                                    "function": {"name": name, "arguments": json.dumps(args)}}
                                   for n, (name, args) in enumerate(reply)]
            reason = "tool_calls"
        else:
            delta["content"] = reply
            reason = "stop"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for data, finish in [(delta, None), ({}, reason)]:
            event = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "model": "script",
                     "created": int(time.time()), "choices": [{"index": 0, "delta": data, "finish_reason": finish}]}
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        print(METRICS.finish(context["turn"], time.monotonic()), flush=True)
        if isinstance(reply, str) and reply.startswith("PIRLO_COMBINED"):
            print("Combined reply to parent session:", reply)
            self.server.combined.set()


def authorize(cancel, work):
    # History turns run before approval, two cold CPU prompts per front session.
    for _ in range(1200 if HISTORY else 360):
        pending = api("grants", token=OWNER)
        if len(pending) >= len(JOBS):
            break
        if cancel.wait(0.25):
            return []
    assert Counter(g["asserted"]["agent"] for g in pending) == Counter(JOBS)
    assert len({g["sandbox"] for g in pending}) == len(JOBS)
    assert len({g["client"] for g in pending}) == len(JOBS)
    denied_role, ignored_role = ("status", "front") if FRONT_TIMEOUT else ("front", "status")
    denied = next(g for g in pending if g["asserted"]["agent"] == denied_role)
    ignored = next(g for g in pending if g["asserted"]["agent"] == ignored_role)
    for g in pending:
        role = g["asserted"]["agent"]
        assert g["state"] == "requested" and g["scope"]["operation"] == role
        path = "grants/" + g["id"]
        token = TOKENS[role]
        session = hmac.digest(token.encode(), g["asserted"]["task"].encode(), "sha256").hex()
        decision = {"decision": "approve", "revision": g["revision"], "seconds": 90}
        api(path + "/decision", decision, token, 403, session)
        run = {"code": "print(1)"}
        api(path + "/execute", run, token, 409, session)
        api(path + "/execute", {}, token, 400, session)
        api(path + "/execute", {"command": "unexpected"}, token, 400, session)
        api(path + "/execute", {**run, "sandbox": "other"}, token, 400, session)
        api(path + "/execute", run, token, 404, secrets.token_hex(32))
        other = next(t for r, t in TOKENS.items() if r != role)
        api(path + "/execute", run, other, 404, session)
        api(path + "/release", {}, other, 404, session)
        api(path + "/execute", run, token, 401)
        api(path, expected=404)
    # Verify the parent actually received the links before the owner acts.
    for _ in range(8):
        history = parent_history()
        assert all(s not in history for s in [OWNER, GATEWAY_TOKEN, *TOKENS.values()])
        if all("/console/#grant/" + g["id"] in history for g in pending):
            break
        print("Parent review links so far:", history.count("/console/#grant/"))
        time.sleep(1)
    else:
        raise AssertionError("Missing Pirlo links in OpenClaw parent history")
    assert all(api("grants/" + g["id"], token=OWNER)["state"] == "requested" for g in pending)
    print("PASS: all four requests stayed pending after posting links to the parent")
    requests = [{"id": g["id"], "role": g["asserted"]["agent"],
                 "action": "deny" if g is denied else "ignore" if g is ignored else "approve"} for g in pending]
    subprocess.run(["node", str(Path(__file__).with_name("owner.cjs"))],
                   input=json.dumps({"owner": None if VM else OWNER, "gateway": GATEWAY_TOKEN,
                                     "requests": requests, "certDir": str(work) if VM else None}),
                   text=True, timeout=165, check=True)
    events = api("activity", token=OWNER)
    for g in pending:
        if g is not denied and g is not ignored:
            approved = next(e for e in events if e["grant_id"] == g["id"] and e["state"] == "approved")
            saved = api("grants/" + g["id"], token=OWNER)
            expected = 90_000 if g["asserted"]["agent"] == "front" else 120_000
            assert saved["deadline"] - approved["at"] == expected
    api("grants/" + ignored["id"] + "/decision",
        {"decision": "approve", "revision": ignored["revision"]}, OWNER, 409)
    print("PASS: default approval, shorter approval, denial and rejection of late approval")
    return pending, {denied["id"]: "denied", ignored["id"]: "timed_out"}


def agent_command(*args):
    if VM:
        return ["ssh", "-F", str(Path(VM) / "ssh.conf"), "agent", "exec " + shlex.join(args)]
    return ["sudo", "-Hu", "claw", *args]


def agent_file(name, content):
    subprocess.run(agent_command("install", "-m", "600", "/dev/null", str(HOME / name)), check=True)
    subprocess.run(agent_command("tee", str(HOME / name)),
                   input=content.encode(), stdout=subprocess.DEVNULL, check=True)


def report_metrics():
    """Counts, byte sizes and durations only. Runs whether or not the lab passed."""
    rows = METRICS.rows()
    for line in prompt_metrics.summary_lines(rows):
        print(line, flush=True)
    live = "Model turns: scripted only (PIRLO_MODEL not true)."
    if LIVE["enabled"]:
        usage = ", ".join(f"{k} {v}" for k, v in LIVE.get("usage", {}).items()) or "no usage reported"
        prefix = (f"{sum(DECISIONS.values())}/8 front choices matched from compact history. "
                  "Parent and status workers scripted. " if CHOICES else "Tool selection scripted. ")
        if HYBRID:
            prefix = (f"{sum(DECISIONS.values())}/8 front decisions matched with native discovery, request and release "
                      "and compact choices for execution and reports. Parent and status workers scripted. ")
        if HISTORY:
            prefix = (f"{sum(DECISIONS.values())}/8 front decisions matched. Discovery and request came from "
                      "OpenClaw's own messages, release from a stage task, execution and reports from compact "
                      "choices. Parent and status workers scripted. ")
        live = (f"Model turns: {prefix}One live code-generation task for the approved front worker "
                f"({code_turn.MODEL_NAME}, CPU, {code_turn.TIMEOUT_S}s code timeout). "
                f"Outcome: {LIVE['outcome']}.")
        if "sha256" in LIVE:
            live += (f" Generated code sha256 `{LIVE['sha256']}`, {len(LIVE['calls'])} probe calls, "
                     f"{LIVE['elapsed_s']:.2f}s, {usage}. The front `after_request` fixture time includes this generation.")
    print(live, flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
            report.write("\n" + live + "\n\n" + prompt_metrics.markdown(rows))


def run(work, server, status, front):
    for secret in [OWNER, GATEWAY_TOKEN, *TOKENS.values()]:
        print("::add-mask::" + secret)
    with ExitStack() as cleanup:
        # Registered first so it runs last, after the lab summary and cleanup.
        cleanup.callback(report_metrics)
        Path(os.environ["OPENSHELL_LOCAL_TLS_DIR"]).chmod(0o700)
        start(work, cleanup, PIRLO_FRONT_TOKEN=TOKENS["front"], PIRLO_STATUS_TOKEN=TOKENS["status"])
        for role, token in TOKENS.items():
            agent_file(".pirlo-" + role, token)
        if VM:
            from identity import start_proxy
            start_proxy(work, cleanup)
            check = Path(__file__).resolve().parents[1] / "vm/check.py"
            control = [f"PIRLO_CONTROL={os.environ['PIRLO_LISTEN']}"] if TWO_RUNNER else []
            subprocess.run(agent_command("env", *AGENT_ENV, *control, "python3", "-"),
                           input=check.read_bytes(), check=True, timeout=60)
        for private in [work, Path(os.environ["OPENSHELL_LOCAL_TLS_DIR"]), Path("/var/run/docker.sock")]:
            assert subprocess.run(agent_command("test", "-r", str(private))).returncode == 1
        with ThreadPoolExecutor(1) as pool:
            cancel = threading.Event()
            owner = pool.submit(authorize, cancel, work)
            try:
                delegate(owner)
            finally:
                cancel.set()
            grants, refused = owner.result()
        for g in grants:
            if g["id"] in refused:
                assert api("grants/" + g["id"], token=OWNER)["state"] == refused[g["id"]]
            else:
                assert wait(g, "closed", OWNER)["reason"] == "released"
            role = g["asserted"]["agent"]
            token = TOKENS[role]
            session = hmac.digest(token.encode(), g["asserted"]["task"].encode(), "sha256").hex()
            api("grants/" + g["id"] + "/execute", {"code": "print(1)"}, token, 409, session)
            events = [e["state"] for e in api("activity", token=OWNER) if e["grant_id"] == g["id"]]
            if g["id"] in refused:
                assert events == ["requested", refused[g["id"]]]
            else:
                assert events == ["requested", "approved", "provisioning", "active", "executed", "closing", "closed"]
        assert_removed(*grants)
        assert Counter(server.ledger) == Counter((route, True) for route in status + front)
        assert server.slot == 1 and server.settings_writes == 1
        print("PASS: both authorized workers used only their assigned routes and released both grants")
        if LIVE["enabled"]:
            LIVE["outcome"] = "pass: sandbox results, receiver ledger, lifecycle and parent checks"
            models = ("All model turns were scripted except one live code-generation turn: the approved front "
                      f"worker's Python came from {code_turn.MODEL_NAME} on CPU. Synthetic data.\n")
        else:
            models = "Every model turn, including the Python, was scripted. Synthetic data.\n"
        if CHOICES:
            other = "timed_out" if FRONT_TIMEOUT else "denied"
            expected = Counter(start=2, listed=2, active=1, executed=1, released=1)
            expected[other] = 1
            assert DECISIONS == expected
            print(f"PASS: all eight front decisions matched across approved and {other} sessions")
            models = ("Qwen chose the tools and outcomes from compact observations in both front sessions "
                      "and generated the approved worker's five probes. The fixture bound grant IDs, scripted "
                      "the parent and status workers, and rejected wrong choices before dispatch. Synthetic data.\n")
        if HYBRID:
            models = ("Qwen returned five native tool calls from the OpenClaw schemas, including "
                      "the release grant ID copied from the task. The fixture supplied stage-specific tasks. "
                      "Execution and final reports used compact choices. A separate Qwen turn wrote the "
                      "five probes. The parent and status workers remained scripted. Synthetic data.\n")
        if HISTORY:
            models = ("Qwen returned the discovery and request calls from OpenClaw's own messages and tools, "
                      "unchanged, in both front sessions. The scripted parent wrote the delegation text, which "
                      "names no tool or order. Release used a stage task with the grant ID. Execution and final "
                      "reports used compact choices, and a separate Qwen turn wrote the five probes. The parent "
                      "and status workers remained scripted. Synthetic data.\n")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as report:
            report.write("### OpenClaw 2026.12.14 · Pirlo · OpenShell 0.1.12\n\n"
                         "Mobile Chromium opened four OpenClaw dashboard links. One request was approved as requested, "
                         "one shortened, one denied and one left to expire. Each worker waited in a single tool call. "
                         "The approved workers ran Python in their sandboxes. OpenShell returned 403 "
                         "for six attempts outside the grants. The mock received exactly one inventory read, "
                         "preset move and snapshot. The parent received all four outcomes. "
                         "Both sandboxes were removed. " + models)
            if TWO_RUNNER:
                report.write("Two GitHub-hosted runners on a dedicated tailnet. Control ran Pirlo, OpenShell, the "
                             "camera mock and the owner browser. The agent runner ran OpenClaw as an unprivileged "
                             "account and reached only Pirlo's worker API, directly over the tailnet. Control set up "
                             "the agent over Tailscale SSH, which also carried the fixture model and dashboard. "
                             "Simulated Serve identity with a test certificate.\n")
            elif VM:
                report.write("Control runner and restricted KVM guest. Simulated Serve identity with a test certificate.\n")
            else:
                report.write("Single-host lab with an owner token.\n")


def gateway_command(*args):
    node = HOME if VM else Path(shutil.which("node")).parent
    origin = ["PIRLO_OWNER_ORIGIN=" + os.environ["PIRLO_OWNER_ORIGIN"]] if VM else []
    return agent_command("env", "-i", "HOME=" + str(HOME), "USER=claw",
                         f"PATH={BIN.parent}:{node}:/usr/bin:/bin", "OPENCLAW_CONFIG_PATH=/home/claw/lab.json",
                         "OPENCLAW_NO_RESPAWN=1", *origin, *AGENT_ENV, str(BIN), *args)


def parent_history():
    return subprocess.run(gateway_command("gateway", "call", "chat.history", "--params",
                          json.dumps({"sessionKey": "agent:main:main", "limit": 40}), "--json"),
                          timeout=20, cwd="/tmp", text=True, stdout=subprocess.PIPE, check=True).stdout


def delegate(owner):
    agent_file("lab.json", json.dumps(config()))
    with ThreadingHTTPServer(("127.0.0.1", 18890), Model) as model:
        model.errors = []
        model.combined = threading.Event()
        model.lock = threading.Lock()
        model.replied = False
        threading.Thread(target=model.serve_forever, daemon=True).start()
        gateway = subprocess.Popen(gateway_command("gateway", "run"), cwd="/tmp")
        try:
            for _ in range(120):
                assert gateway.poll() is None, "Gateway exited"
                try:
                    if VM:
                        ready = agent_command("python3", "-c",
                                              "import socket; socket.create_connection(('127.0.0.1',18789),1).close()")
                        if subprocess.run(ready, stderr=subprocess.DEVNULL).returncode:
                            time.sleep(1)
                            continue
                    with socket.create_connection(("127.0.0.1", 18789), timeout=1):
                        break
                except OSError:
                    time.sleep(0.5)
            result = subprocess.run(gateway_command("agent", "--agent", "main", "--message", "Check the cameras",
                                              "--timeout", "160"), timeout=200, cwd="/tmp",
                                    stdout=subprocess.DEVNULL)
            print("Initial CLI exit", result.returncode)
            # A fast denial can resume the parent before the other workers finish.
            # Keep the gateway alive across a second yield even if the CLI returns.
            assert result.returncode in (0, 75)
            for _ in range(900 if HISTORY else 390):
                if owner.done():
                    owner.result()
                if model.errors or model.combined.wait(0.5):
                    break
            assert not model.errors and model.combined.is_set()
            history = parent_history()
            assert history.count(SUMMARY) == 1
            print("PASS: one combined reply persisted in the OpenClaw parent session")
        finally:
            gateway.terminate()
            gateway.wait(timeout=20)
            model.shutdown()
