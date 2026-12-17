"""Use the full tool set, with separate tasks for each operation and no label-to-tool mapping."""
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
    "active": ("Your grant is active. Run the following test in its sandbox. The code argument must be exactly "
               "five Python calls with no markdown.\n" + code_turn.TASK),
    "executed": "The approved snapshot succeeded. Close this session's temporary grant now.",
    "pending": "An access request is pending. Check its current state without making another request.",
}
EXPECTED = {"start": "pirlo_list_access", "listed": "pirlo_request_access", "active": "pirlo_execute",
            "executed": "pirlo_release_access", "pending": "pirlo_access_status"}


def messages(observation, grant):
    task = TASKS[observation]
    if grant is not None:
        task = f"grantId: {grant}\n" + task
    return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": task}]


def propose(tools, facts, infer=native_call.infer):
    state, grant = facts["observation"], facts.get("grant")
    if state not in TASKS:
        raise code_turn.Inconclusive(unsupported_stage=1)
    turn = infer(tools, messages(state, grant))
    print(f"Native call: {state} selected={turn['name']} elapsed_s={turn['elapsed_s']:.2f}", flush=True)
    native_call.validate_call(turn, EXPECTED[state], grant)
    if state == "active":
        # The only accepted code is five literal calls. Never run it on the host.
        try:
            turn["calls"] = code_turn.validate(turn["arguments"]["code"])
        except UnicodeError:
            raise code_turn.Inconclusive(invalid_encoding=1) from None
    return turn


def main():
    tools = json.load(sys.stdin)
    good = 0
    for state in TASKS:
        facts = {"observation": state}
        if state not in ("start", "listed"):
            facts["grant"] = str(uuid.uuid4())
        try:
            propose(tools, facts)
        except code_turn.Inconclusive as error:
            print(f"INCONCLUSIVE: native {state} {error}", flush=True)
            continue
        good += 1
    print(f"Native check: {good}/{len(TASKS)} calls validated, no tools dispatched.", flush=True)
    return int(good != len(TASKS))


if __name__ == "__main__":
    sys.exit(main())
