"""Privacy-safe prompt size and timing metrics for the scripted fixture model.

Only roles, phases, counts, UTF-8 byte sizes and durations are kept. No prompt,
message, tool result, token, identifier or code text is stored or reported.
"""
import json
import threading

ROLE_ORDER = ["main", "front", "status"]
PHASE_ORDER = ["start", "after_list", "after_request", "after_execute", "after_release",
               "wake", "summary", "after_combined", "extra"]
# What happened between the previous model reply in a worker session and this request.
WAITS = {"after_list": ("tool", "pirlo_list_access"),
         "after_request": ("owner", "owner decision and sandbox start (blocking pirlo_request_access)"),
         "after_execute": ("tool", "pirlo_execute in the sandbox"),
         "after_release": ("tool", "pirlo_release_access")}


def utf8_bytes(value):
    """UTF-8 size of a JSON value in compact form."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return len(text.encode("utf-8", "surrogatepass"))


class PromptMetrics:
    def __init__(self):
        self.lock = threading.Lock()
        self.turns = []
        self.replied = {}

    def begin(self, request, role, phase, session, started):
        """Measure one model request. session stays internal and is never reported."""
        messages = request.get("messages") or []
        tools = request.get("tools") or []
        turn = {"role": role, "phase": phase, "messages": len(messages),
                "message_bytes": utf8_bytes(messages), "tools": len(tools), "tool_bytes": utf8_bytes(tools),
                "_session": session, "_started": started}
        with self.lock:
            previous = self.replied.get(session) if session else None
        if previous is not None and phase in WAITS:
            turn["wait"] = WAITS[phase][0]
            turn["wait_s"] = max(0.0, started - previous)
        return turn

    def finish(self, turn, finished):
        """Record the fixture's handling time and return a plain log line."""
        turn["model_s"] = max(0.0, finished - turn["_started"])
        with self.lock:
            if turn["_session"]:
                self.replied[turn["_session"]] = finished
            self.turns.append({k: v for k, v in turn.items() if not k.startswith("_")})
        return "Prompt metrics: " + line(turn)

    def rows(self):
        with self.lock:
            turns = list(self.turns)
        return aggregate(turns)


def label(turn):
    return f"role={turn.get('role', 'unknown')} phase={turn.get('phase', 'unknown')}"


def line(turn):
    parts = [label(turn), f"messages={turn['messages']}", f"message_bytes={turn['message_bytes']}",
             f"tools={turn['tools']}", f"tool_bytes={turn['tool_bytes']}"]
    if "wait_s" in turn:
        parts.append(f"{turn['wait']}_wait_s={turn['wait_s']:.2f}")
    if "model_s" in turn:
        parts.append(f"fixture_model_ms={turn['model_s'] * 1000:.1f}")
    return " ".join(parts)


def _order(key):
    role, phase = key
    return (ROLE_ORDER.index(role) if role in ROLE_ORDER else len(ROLE_ORDER), role,
            PHASE_ORDER.index(phase) if phase in PHASE_ORDER else len(PHASE_ORDER), phase)


def aggregate(turns):
    rows = {}
    for turn in turns:
        row = rows.setdefault((turn["role"], turn["phase"]), {
            "role": turn["role"], "phase": turn["phase"], "requests": 0, "messages": 0,
            "message_bytes": 0, "tool_bytes": 0, "model_s": 0.0, "waits": 0, "wait_s": 0.0,
            "wait": None})
        row["requests"] += 1
        for field in ["messages", "message_bytes", "tool_bytes", "model_s"]:
            row[field] = max(row[field], turn.get(field, 0))
        if "wait_s" in turn:
            row["waits"] += 1
            row["wait"] = turn["wait"]
            row["wait_s"] = max(row["wait_s"], turn["wait_s"])
    return [rows[key] for key in sorted(rows, key=_order)]


def summary_lines(rows):
    lines = []
    for row in rows:
        parts = [label(row), f"requests={row['requests']}", f"max_messages={row['messages']}",
                 f"max_message_bytes={row['message_bytes']}", f"max_tool_bytes={row['tool_bytes']}",
                 f"max_fixture_model_ms={row['model_s'] * 1000:.1f}"]
        if row["waits"]:
            parts.append(f"max_{row['wait']}_wait_s={row['wait_s']:.2f} waits={row['waits']}")
        lines.append("Prompt summary: " + " ".join(parts))
    return lines


def markdown(rows):
    out = ["#### Scripted model requests by role and phase", "",
           "Sizes are UTF-8 bytes of the compact JSON `messages` and `tools` arrays OpenClaw sent to "
           "the fixture model. Fixture model time is the scripted server's handling time, not a real "
           "model. Owner wait is the time from the reply that called `pirlo_request_access` to the "
           "worker's next model request, so it covers the owner's decision and the sandbox start. "
           "Tool wait measures the other Pirlo calls the same way. Values are maxima per row.", "",
           "| Role | Phase | Requests | Messages | Message bytes | Tool bytes | Fixture model ms | Wait | Wait s |",
           "|---|---|--:|--:|--:|--:|--:|---|--:|"]
    for row in rows:
        wait = WAITS[row["phase"]][1] if row["waits"] else "none"
        wait_s = f"{row['wait_s']:.2f}" if row["waits"] else "-"
        out.append(f"| {row['role']} | {row['phase']} | {row['requests']} | {row['messages']} | "
                   f"{row['message_bytes']} | {row['tool_bytes']} | {row['model_s'] * 1000:.1f} | "
                   f"{row['wait'] + ': ' + wait if row['waits'] else wait} | {wait_s} |")
    if not rows:
        out.append("| none | - | 0 | - | - | - | - | none | - |")
    return "\n".join(out) + "\n\n"
