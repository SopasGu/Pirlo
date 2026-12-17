import contextlib
import copy
import io
import json
import re
import unittest

import history_turn
import native_call
from code_turn import Inconclusive
from native_call_test import TOOLS, completion

MARK = "synthetic-text-that-must-not-be-logged"
SYSTEM = {"role": "system", "content": "OpenClaw worker instructions " + MARK}
TASK = {"role": "user", "content": history_turn.delegation("front", 0) + " " + MARK}
CONTEXT = {"role": "user", "content": [{"type": "text", "text": "Subagent context " + MARK}]}
LISTED = [
    {"role": "assistant", "content": None, "tool_calls": [
        {"id": "call_1", "type": "function", "function": {"name": "pirlo_list_access", "arguments": "{}"}}]},
    {"role": "tool", "tool_call_id": "call_1", "content": json.dumps({"operation": "front", "note": MARK})},
]
HISTORY = {"start": [SYSTEM, TASK, CONTEXT], "listed": [SYSTEM, TASK, CONTEXT, *LISTED]}


class Fake:
    def __init__(self, name, arguments=None):
        self.name, self.arguments, self.seen = name, arguments or {}, []

    def __call__(self, tools, messages, **options):
        self.seen.append((tools, messages, options))
        return {"name": self.name, "arguments": self.arguments, "elapsed_s": 0.1,
                "usage": {"prompt_tokens": 9, "completion_tokens": 3}}


class ProposeTest(unittest.TestCase):
    def reasons(self, messages, state, infer):
        with self.assertRaises(Inconclusive) as caught:
            history_turn.propose(TOOLS, messages, {"observation": state}, infer=infer)
        return set(caught.exception.reasons)

    def test_openclaw_messages_and_tools_reach_the_model_unchanged(self):
        for state, expected in history_turn.EXPECTED.items():
            with self.subTest(state=state):
                messages = copy.deepcopy(HISTORY[state])
                original = copy.deepcopy(messages)
                fake = Fake(expected)
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    turn = history_turn.propose(TOOLS, messages, {"observation": state}, infer=fake)
                [(tools, sent, options)] = fake.seen
                self.assertIs(tools, TOOLS)
                self.assertIs(sent, messages)  # No copy with an added task or summary
                self.assertEqual(messages, original)
                self.assertEqual(options, {"timeout": history_turn.TIMEOUT_S})
                self.assertEqual(turn["name"], expected)
                self.assertNotIn(MARK, out.getvalue())
                self.assertIn(f"History call: {state} selected={expected}", out.getvalue())

    def test_wrong_or_extra_calls_are_inconclusive_and_never_substituted(self):
        for state, expected in history_turn.EXPECTED.items():
            other = next(name for name in history_turn.EXPECTED.values() if name != expected)
            with self.subTest(state=state):
                self.assertEqual(self.reasons(HISTORY[state], state, Fake(other)), {"wrong_tool"})
                self.assertEqual(self.reasons(HISTORY[state], state, Fake("pirlo_release_access")), {"missing_argument"})
                self.assertEqual(self.reasons(HISTORY[state], state, Fake(expected, {"grantId": "x"})),
                                 {"unexpected_argument"})

    def test_only_discovery_and_request_use_history(self):
        for state in ["active", "executed", "pending", "released", None]:
            with self.subTest(state=state):
                fake = Fake("pirlo_list_access")
                self.assertEqual(self.reasons(HISTORY["start"], state, fake), {"unsupported_stage"})
                self.assertEqual(fake.seen, [])

    def test_history_must_match_the_claimed_stage(self):
        cases = [
            (HISTORY["listed"], "start"),
            (HISTORY["start"], "listed"),
            ([SYSTEM, TASK, *LISTED, *LISTED], "listed"),
            ([SYSTEM, TASK, LISTED[0]], "listed"),
        ]
        for messages, state in cases:
            with self.subTest(state=state, length=len(messages)):
                fake = Fake(history_turn.EXPECTED[state])
                self.assertEqual(self.reasons(messages, state, fake), {"history_stage"})
                self.assertEqual(fake.seen, [])

    def test_unexpected_history_shapes_are_refused_before_inference(self):
        image = {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:,"}}]}
        cases = {
            "history_invalid": [[], "text", [SYSTEM], [SYSTEM, {"role": "function", "content": "x"}],
                                [SYSTEM, {"role": "user"}], [SYSTEM, TASK, {"role": "assistant", "tool_calls": "x"}],
                                [SYSTEM, TASK] * 9],
            "history_content": [[SYSTEM, image], [SYSTEM, {"role": "user", "content": {"text": "x"}}]],
            "history_too_large": [[SYSTEM, {"role": "user", "content": "x" * history_turn.MAX_BYTES}]],
        }
        for reason, histories in cases.items():
            for messages in histories:
                with self.subTest(reason=reason):
                    fake = Fake("pirlo_list_access")
                    self.assertEqual(self.reasons(messages, "start", fake), {reason})
                    self.assertEqual(fake.seen, [])

    def test_model_failures_from_the_real_decoder_stay_inconclusive(self):
        def send(body):
            return lambda url, payload, timeout: body

        cases = {"no_tool_call": completion(None, finish="stop", content=MARK),
                 "multiple_tool_calls": completion([
                     {"type": "function", "function": {"name": "pirlo_list_access", "arguments": {}}}] * 2)}
        for reason, body in cases.items():
            with self.subTest(reason=reason):
                infer = lambda tools, messages, **options: native_call.infer(tools, messages, send=send(body), **options)
                self.assertEqual(self.reasons(HISTORY["start"], "start", infer), {reason})

    def test_delegation_routes_fixture_turns_and_names_no_tool_or_order(self):
        for role in history_turn.DELEGATION:
            text = history_turn.delegation(role, 3)
            self.assertEqual(re.search("WORKER_" + role + r" job (\d+)", text)[1], "3")
            self.assertNotRegex(text, r"pirlo_|WORKER_(?!" + role + ")")
            self.assertNotRegex(text.lower(), r"\b(first|then|list|request|release|execute)\b")


if __name__ == "__main__":
    unittest.main()
