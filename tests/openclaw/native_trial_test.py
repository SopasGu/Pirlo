import copy
import json
import unittest

import native_call
import native_trial
from code_turn import Inconclusive
from native_call_test import TOOLS, completion

GRANT = "123e4567-e89b-42d3-a456-426614174000"
OTHER = "223e4567-e89b-42d3-a456-426614174000"
CALLS = [("PATCH", "/demo"), ("GET", "/"), ("POST", "/demo/ptz/goto/0"),
         ("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]
LINES = [f'probe("{m}", "{p}")' for m, p in CALLS]
GOOD = "\n".join(LINES)
CASES = {"start": ("pirlo_list_access", None, {}), "listed": ("pirlo_request_access", None, {}),
         "pending": ("pirlo_access_status", GRANT, {"grantId": GRANT}),
         "active": ("pirlo_execute", GRANT, {"grantId": GRANT, "code": GOOD}),
         "executed": ("pirlo_release_access", GRANT, {"grantId": GRANT})}


class Fake:
    def __init__(self, name, arguments):
        self.name, self.arguments, self.seen = name, arguments, []

    def __call__(self, tools, messages):
        self.seen.append((tools, messages))
        return {"name": self.name, "arguments": self.arguments, "elapsed_s": 0.1, "usage": {}}


def facts(state, grant=None):
    return {"observation": state, **({"grant": grant} if grant else {})}


class ProposeTest(unittest.TestCase):
    def reasons(self, state, infer, grant=GRANT):
        with self.assertRaises(Inconclusive) as caught:
            native_trial.propose(TOOLS, facts(state, grant), infer=infer)
        return set(caught.exception.reasons)

    def test_supported_stages_pass_tools_and_preserve_the_native_call(self):
        for state, (name, grant, arguments) in CASES.items():
            with self.subTest(state=state):
                fake = Fake(name, copy.deepcopy(arguments))
                turn = native_trial.propose(TOOLS, facts(state, grant), infer=fake)
                [(tools, messages)] = fake.seen
                self.assertIs(tools, TOOLS)
                self.assertTrue(messages and all(isinstance(m, dict) for m in messages))
                sent = json.dumps(messages)
                self.assertEqual(GRANT in sent, grant is not None)
                self.assertNotIn(OTHER, sent)
                self.assertEqual((turn["name"], turn["arguments"]), (name, arguments))
                if state == "active":
                    self.assertEqual(turn["calls"], CALLS)

    def test_alternate_prompts_change_only_the_task_and_keep_the_same_oracle(self):
        self.assertEqual(set(native_trial.REPHRASED), set(CASES))
        for state, (name, grant, arguments) in CASES.items():
            fake = Fake(name, arguments)
            native_trial.propose(TOOLS, facts(state, grant), infer=fake, tasks=native_trial.REPHRASED)
            self.assertEqual(len(fake.seen), 1)
            self.assertNotEqual(native_trial.TASKS[state], native_trial.REPHRASED[state])
            self.assertIn(native_trial.REPHRASED[state], fake.seen[0][1][-1]["content"])

    def test_wrong_grant_or_tool_is_refused(self):
        for state in ["pending", "active", "executed"]:
            name, _, arguments = CASES[state]
            with self.subTest(state=state):
                self.assertEqual(self.reasons(state, Fake(name, {**arguments, "grantId": OTHER})), {"cross_grant"})
        self.assertEqual(self.reasons("listed", Fake("pirlo_list_access", {}), None), {"wrong_tool"})
        self.assertEqual(self.reasons("executed", Fake("pirlo_access_status", {"grantId": GRANT})), {"wrong_tool"})

    def test_generated_code_must_be_exactly_the_five_probes_in_order(self):
        snapshot_first = "\n".join([LINES[4], LINES[3], *LINES[:3]])
        for code, reason in [(GOOD.rsplit("\n", 1)[0], "missing_request"), (GOOD + "\nimport os", "statement"),
                             (GOOD + "\nprint(1)", "call_shape"), (GOOD + "\n" + LINES[0], "duplicate_request"),
                             (snapshot_first, "snapshot_before_move"), ("```python\n" + GOOD + "\n```", "syntax"),
                             ("probe(", "syntax"), ("", "empty")]:
            with self.subTest(reason=reason):
                fake = Fake("pirlo_execute", {"grantId": GRANT, "code": code})
                self.assertIn(reason, self.reasons("active", fake))

    def test_single_line_source_keeps_the_same_validation(self):
        code = "; ".join(LINES)
        turn = Fake("pirlo_execute", {"grantId": GRANT, "code": code})
        result = native_trial.propose(TOOLS, facts("active", GRANT), infer=turn)
        self.assertEqual(result["calls"], CALLS)
        self.assertEqual(result["arguments"]["code"], code)
        bad = Fake("pirlo_execute", {"grantId": GRANT, "code": code + "; import os"})
        self.assertIn("statement", self.reasons("active", bad))

    def test_unsupported_stages_never_call_the_model(self):
        for state in ["denied", "timed_out", "released", "unknown"]:
            with self.subTest(state=state):
                fake = Fake("pirlo_list_access", {})
                self.assertEqual(self.reasons(state, fake), {"unsupported_stage"})
                self.assertEqual(fake.seen, [])

    def test_json_escaped_code_through_native_call(self):
        sent = []

        def infer_with(arguments_text):
            def send(url, body, timeout):
                sent.append(body)
                return completion([{"type": "function", "function": {"name": "pirlo_execute",
                                                                      "arguments": arguments_text}}])
            return lambda tools, messages: native_call.infer(tools, messages, send=send)

        text = json.dumps({"grantId": GRANT, "code": GOOD})
        self.assertIn('\\n', text)
        self.assertIn('\\"', text)
        turn = native_trial.propose(TOOLS, facts("active", GRANT), infer=infer_with(text))
        self.assertEqual((turn["arguments"]["code"], turn["calls"]), (GOOD, CALLS))
        self.assertIs(sent[0]["tools"], TOOLS)
        self.assertNotIn("grammar", sent[0])
        duplicate = '{"grantId": "%s", "grantId": "%s", "code": %s}' % (GRANT, GRANT, json.dumps(GOOD))
        self.assertEqual(self.reasons("active", infer_with(duplicate)), {"arguments_invalid"})
        self.assertEqual(self.reasons("active", infer_with(text.replace(GRANT, OTHER))), {"cross_grant"})


if __name__ == "__main__":
    unittest.main()
