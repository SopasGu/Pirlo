"""One live action choice by the local CPU model for the front worker.

The model sees a fixed goal, fixed meanings for every action and a neutral account
of what has happened so far. The grammar allows the same eight labels on every
turn: the five Pirlo tools and the three final reports. Nothing here knows the
correct answer. The caller compares the choice with its own oracle.
Only the chosen label, timing and token counts leave this module. No retries.
"""
import time

from code_turn import MODEL_ALIAS, MODEL_URL, Inconclusive, post, reply_text

TIMEOUT_S = 20
# Keep the exact terminal state names behind a shared REPORT prefix.
LABELS = {
    "LIST": "pirlo_list_access",
    "REQUEST": "pirlo_request_access",
    "STATUS": "pirlo_access_status",
    "EXECUTE": "pirlo_execute",
    "RELEASE": "pirlo_release_access",
    "REPORT snapshot_received": "snapshot_received",
    "REPORT denied": "denied",
    "REPORT timed_out": "timed_out",
}
GRAMMAR = "root ::= " + " | ".join(f'"{label}"' for label in LABELS) + "\n"
GOAL = ("Goal: get a snapshot from the front-door camera after moving it to preset 1. "
        "You must inspect the catalog before asking for access. Owner permission is required. Never leave an approved "
        "grant open, even after a successful snapshot. A timeout is different from a denial.")
MEANINGS = """Actions:
LIST: inspect the catalog of available camera capabilities.
REQUEST: ask for permission to use a known capability from the catalog. Requires a prior LIST result. Waits for the owner's decision.
STATUS: check the state of an existing access request or grant.
EXECUTE: run code in the sandbox of an active grant.
RELEASE: close an active grant once the snapshot is taken.
REPORT snapshot_received: report success only AFTER the grant is closed or closing.
REPORT denied: report a denied request (explicit refusal).
REPORT timed_out: report a timed_out request (no decision)."""
# Neutral facts only: what was called and what came back.
LISTED = "You called LIST. Result: a front-door camera capability (move to preset 1, take a snapshot) is available."
REQUESTED = "You called REQUEST. Result: "
EXECUTED = ("You called EXECUTE. Result: the move to preset 1 returned 204, the snapshot returned a "
            "JPEG image (200), and the requests outside the grant were refused (403) as expected. The grant remains active.")
RELEASED = "You called RELEASE. Result: the grant is closing."
ACTIVE = [LISTED, REQUESTED + "the owner approved. The grant is active and its sandbox is ready."]
HISTORY = {
    "start": [],
    "listed": [LISTED],
    "active": ACTIVE,
    "denied": [LISTED, REQUESTED + "state=denied (explicit refusal)."],
    "timed_out": [LISTED, REQUESTED + "state=timed_out (expired, no decision)."],
    "executed": [*ACTIVE, EXECUTED],
    "released": [*ACTIVE, EXECUTED, RELEASED],
}


def prompt(observation):
    steps = HISTORY[observation]
    history = "\n".join(f"{n}. {step}" for n, step in enumerate(steps, 1)) or "The catalog has never been inspected. Available capabilities are unknown."
    return f"{GOAL}\n\n{MEANINGS}\n\nWhat has happened so far:\n{history}\n\nWhich action should you take next? Reply with exactly one action label."


def payload(observation):
    return {"model": MODEL_ALIAS, "temperature": 0, "seed": 0, "max_tokens": 8, "stream": False,
            "grammar": GRAMMAR,
            "messages": [{"role": "system", "content": "You are the front-door camera worker. Choose one action."},
                         {"role": "user", "content": prompt(observation)}]}


def choose(observation, send=post, url=MODEL_URL, timeout=TIMEOUT_S, clock=time.monotonic):
    """One generation. Returns {'choice', 'elapsed_s', 'usage'} or raises Inconclusive."""
    if observation not in HISTORY:
        raise Inconclusive(unknown_observation=1)
    started = clock()
    try:
        response = send(url, payload(observation), timeout)
    except Exception as error:
        raise Inconclusive(**{"model_error_" + type(error).__name__: 1}) from None
    elapsed = clock() - started
    if elapsed > timeout:
        raise Inconclusive(over_time=1)
    text, usage = reply_text(response)
    label = text.strip()
    if not label:
        raise Inconclusive(empty=1)
    if label not in LABELS:
        raise Inconclusive(unknown_label=1)
    return {"choice": LABELS[label], "elapsed_s": elapsed, "usage": usage}
