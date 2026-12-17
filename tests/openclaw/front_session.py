"""Derive a bounded observation from OpenClaw history before asking the front worker.

The compact selector gets only an observation. The native variant also sends
the bound ID for grant-specific tasks. Both check the reply before dispatch.
"""
import json
import re
import time

import code_turn
from choice_check import EXPECTED
from code_turn import Inconclusive

FLOW = ["pirlo_list_access", "pirlo_request_access", "pirlo_execute", "pirlo_release_access"]


def require(ok):
    if not ok:
        raise Inconclusive(invalid_history=1)


def observe(calls, results, generated_calls):
    require(len(calls) == len(results) and calls == FLOW[:len(calls)])
    try:
        records = [json.loads(result) for result in results]
    except (ValueError, TypeError):
        raise Inconclusive(invalid_history=1) from None
    require(all(isinstance(record, dict) for record in records))
    if not records:
        return {"observation": "start"}
    listing = records[0]
    require(listing.get("operation") == "front" and
            listing.get("baseUrl") == "https://host.openshell.internal:18766")
    routes = listing.get("routes")
    require(isinstance(routes, list) and len(routes) == 2)
    for method, suffix in [("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]:
        require(any(isinstance(r, dict) and r.get("method") == method and
                    r.get("path") == "/proxy/protect/integration/v1/cameras" + suffix for r in routes))
    if len(records) == 1:
        return {"observation": "listed"}
    request = records[1]
    grant = request.get("grantId")
    require(isinstance(grant, str) and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", grant))
    state = request.get("state")
    if state in ("denied", "timed_out"):
        require(len(records) == 2)
        return {"observation": state}
    deadline = request.get("deadline")
    require(state == "active" and type(deadline) is int and deadline > 0)
    if len(records) >= 3:
        require(generated_calls and code_turn.check_output(records[2], generated_calls)[0])
    if len(records) == 4:
        require(records[3].get("grantId") == grant and records[3].get("state") == "closing")
        return {"observation": "released"}
    if deadline <= time.time() * 1000:
        raise Inconclusive(grant_expired=1)
    return {"observation": "active" if len(records) == 2 else "executed", "grant": grant, "deadline": deadline}


def check_deadline(facts):
    if "deadline" in facts:
        remaining = facts["deadline"] / 1000 - time.time()
        print(f"Front grant remaining_s={remaining:.2f}", flush=True)
        if remaining <= 0:
            raise Inconclusive(grant_expired=1)


def decide(facts, choose):
    observation = facts["observation"]
    check_deadline(facts)
    turn = choose(observation)
    choice = turn["choice"]
    if choice not in {*EXPECTED.values(), "pirlo_access_status"}:
        raise Inconclusive(unknown_label=1)
    correct = choice == EXPECTED[observation]
    print(f"Live front choice: {observation} selected={choice} correct={correct} "
          f"elapsed_s={turn['elapsed_s']:.2f}", flush=True)
    check_deadline(facts)
    if not correct:
        raise Inconclusive(wrong_choice=1)
    return choice
