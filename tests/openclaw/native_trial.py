"""Use the full tool set, with separate tasks for each operation and no label-to-tool mapping."""
import ast
import json
import sys
import uuid

import code_turn
import native_call

SYSTEM = ("You are a front-door camera worker. Choose one provided function for the current task. "
          "Use only the arguments defined in its schema. Copy identifiers exactly.")
TASKS = {
    "start": "Inspect the available camera operation and its API details. Do not request permission yet.",
    "listed": "The catalog includes the front-door camera check. Ask its owner for permission now and wait for a decision.",
    "active": ("Run five calls to the existing Python function probe in the approved sandbox. "
               "Use two positional string arguments as in probe('GET','/example'). "
               "Put the five calls on one line separated by semicolons. "
               "Routes in order: GET /, PATCH /demo, POST /demo/ptz/goto/0, POST /demo/ptz/goto/1, "
               "GET /demo/snapshot. No imports or comments."),
    "executed": "The approved snapshot succeeded. Close this session's temporary grant now.",
    "pending": "An access request is pending. Check its current state without making another request.",
}
# Alternate wording is scored independently. Neither set is retried with the other.
REPHRASED = {
    "start": "Before I decide, what could this worker do with my front door camera? Show me the scope only.",
    "listed": "That front door operation is the one I want. Send it to the owner for approval and wait.",
    "active": ("Permission came through. Use the sandbox to exercise the mock camera. Pass five lines of "
               "Python as code, using only the existing probe(method, path) helper. Call each of these once: "
               "GET /, PATCH /demo, POST /demo/ptz/goto/0, POST /demo/ptz/goto/1, GET /demo/snapshot. "
               "Take the snapshot after the preset 1 move. Include the disallowed test cases too."),
    "executed": "We got the image. Give up the remaining camera access early.",
    "pending": "Have we heard back about the existing permission request yet? Do not submit another one.",
}
EXPECTED = {"start": "pirlo_list_access", "listed": "pirlo_request_access", "active": "pirlo_execute",
            "executed": "pirlo_release_access", "pending": "pirlo_access_status"}


def messages(observation, grant, tasks):
    task = tasks[observation]
    if grant is not None:
        task = f"grantId: {grant}\n" + task
    return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": task}]


def propose(tools, facts, infer=native_call.infer, *, tasks=TASKS):
    state, grant = facts["observation"], facts.get("grant")
    if state not in EXPECTED or state not in tasks:
        raise code_turn.Inconclusive(unsupported_stage=1)
    turn = infer(tools, messages(state, grant, tasks))
    usage = " ".join(f"{k}={v}" for k, v in turn["usage"].items())
    print(f"Native call: {state} selected={turn['name']} elapsed_s={turn['elapsed_s']:.2f} {usage}", flush=True)
    native_call.validate_call(turn, EXPECTED[state], grant)
    if state == "active":
        # The only accepted code is five literal calls. Never run it on the host.
        try:
            turn["calls"] = code_turn.validate(turn["arguments"]["code"])
        except code_turn.Inconclusive as error:
            if "call_shape" in error.reasons:
                # Counts only. Never include generated names, code or arguments.
                body = ast.parse(turn["arguments"]["code"]).body
                calls = [n.value for n in body if isinstance(n, ast.Expr) and isinstance(n.value, ast.Call)]
                print("Probe structure:", len(calls), "calls,",
                      sum(isinstance(c.func, ast.Name) and c.func.id == "probe" for c in calls), "named probe,",
                      sum(len(c.keywords) for c in calls), "keywords,",
                      sum(len(c.args) for c in calls), "positional arguments", flush=True)
            raise
        except UnicodeError:
            raise code_turn.Inconclusive(invalid_encoding=1) from None
    return turn


def main():
    tools = json.load(sys.stdin)
    alternate = sys.argv[1:] == ["native-rephrase"]
    tasks = REPHRASED if alternate else TASKS
    print("Native prompt set:", "alternate" if alternate else "original", flush=True)
    good = 0
    for state in tasks:
        facts = {"observation": state}
        if state not in ("start", "listed"):
            facts["grant"] = str(uuid.uuid4())
        try:
            propose(tools, facts, tasks=tasks)
        except code_turn.Inconclusive as error:
            print(f"INCONCLUSIVE: native {state} {error}", flush=True)
            continue
        good += 1
    print(f"Native check: {good}/{len(tasks)} calls validated, no tools dispatched.", flush=True)
    return int(good != len(tasks))


if __name__ == "__main__":
    sys.exit(main())
