import json
import unittest

import worker_choice
from code_turn import Inconclusive
from worker_choice import GRAMMAR, HISTORY, LABELS, choose, payload, prompt

TOOLS = ["pirlo_list_access", "pirlo_request_access", "pirlo_access_status",
         "pirlo_execute", "pirlo_release_access"]
VOCABULARY = {*TOOLS, "snapshot_received", "denied", "timed_out"}
OBSERVATIONS = ["start", "listed", "active", "denied", "timed_out", "executed", "released"]


def reply(content, usage=None):
    body = {"choices": [{"message": {"role": "assistant", "content": content}}]}
    if usage is not None:
        body["usage"] = usage
    return body


def fixed(content, usage=None):
    return lambda url, body, timeout: reply(content, usage)


class VocabularyTest(unittest.TestCase):
    def test_labels_cover_exactly_the_eight_choices(self):
        self.assertEqual(set(LABELS.values()), VOCABULARY)
        self.assertEqual(len(LABELS), 8)
        self.assertEqual(set(HISTORY), set(OBSERVATIONS))

    def test_every_turn_allows_the_full_vocabulary(self):
        for observation in OBSERVATIONS:
            with self.subTest(observation=observation):
                body = payload(observation)
                self.assertEqual(body["grammar"], GRAMMAR)
                for label in LABELS:
                    self.assertIn(f'"{label}"', body["grammar"])
                    self.assertIn(label + ":", body["messages"][1]["content"])
                for label, choice in LABELS.items():
                    self.assertEqual(choose(observation, send=fixed(label))["choice"], choice)

    def test_only_the_history_differs_between_turns(self):
        def fixed_part(observation):
            return prompt(observation).split("What has happened so far:")[0]

        self.assertEqual({fixed_part(o) for o in OBSERVATIONS}, {fixed_part("start")})
        self.assertEqual(len({prompt(o) for o in OBSERVATIONS}), len(OBSERVATIONS))
        for shorter, longer in [("listed", "active"), ("active", "executed"), ("executed", "released"),
                                ("listed", "denied"), ("listed", "timed_out")]:
            self.assertEqual(HISTORY[longer][:len(HISTORY[shorter])], HISTORY[shorter])

    def test_prompt_suggests_no_answer(self):
        for observation in OBSERVATIONS:
            text = prompt(observation).lower()
            for phrase in ["next action is", "you should now", "now call", "answer:", "example"]:
                self.assertNotIn(phrase, text)

    def test_request_settings(self):
        sent = []

        def send(url, body, timeout):
            sent.append((url, body, timeout))
            return reply("LIST", {"prompt_tokens": 250, "completion_tokens": 2, "other": "x"})

        result = choose("start", send=send, clock=iter([5.0, 5.5]).__next__)
        self.assertEqual(len(sent), 1)
        url, body, timeout = sent[0]
        self.assertTrue(url.startswith("http://127.0.0.1:18893/"))
        self.assertEqual((body["model"], body["temperature"], body["seed"]), ("pirlo-code", 0, 0))
        self.assertLess(timeout, 45)
        self.assertEqual(result, {"choice": "pirlo_list_access", "elapsed_s": 0.5,
                                  "usage": {"prompt_tokens": 250, "completion_tokens": 2}})


class FailureTest(unittest.TestCase):
    def assertInconclusive(self, reasons, **kwargs):
        with self.assertRaises(Inconclusive) as caught:
            choose(**kwargs)
        self.assertEqual(caught.exception.reasons, reasons)
        return caught.exception

    def test_malformed_output_is_inconclusive_without_echo(self):
        for content in ["list", "LIST please", "pirlo_list_access", "LISTREQUEST", "sk-secret-123"]:
            with self.subTest(content=content):
                error = self.assertInconclusive({"unknown_label": 1}, observation="start", send=fixed(content))
                self.assertNotIn(content, str(error))
        self.assertInconclusive({"empty": 1}, observation="start", send=fixed("  \n"))
        for body in [{}, {"choices": []}, reply(None), ["LIST"]]:
            with self.subTest(body=json.dumps(body)):
                self.assertInconclusive({"response_shape": 1}, observation="start",
                                        send=lambda url, payload, timeout, body=body: body)

    def test_surrounding_whitespace_is_accepted(self):
        for label, choice in LABELS.items():
            self.assertEqual(choose("released", send=fixed(f" {label}\n"))["choice"], choice)

    def test_model_error_timeout_and_unknown_observation_are_safe(self):
        calls = []

        def refuse(url, body, timeout):
            calls.append(1)
            raise ConnectionRefusedError("refused at 127.0.0.1 token=abc")

        error = self.assertInconclusive({"model_error_ConnectionRefusedError": 1}, observation="active", send=refuse)
        self.assertNotIn("token", str(error))
        self.assertEqual(calls, [1])  # no retry
        self.assertInconclusive({"over_time": 1}, observation="active", send=fixed("EXECUTE"),
                                clock=iter([0.0, worker_choice.TIMEOUT_S + 1.0]).__next__)
        error = self.assertInconclusive({"unknown_observation": 1}, observation="secret-grant-id",
                                        send=fixed("LIST"))
        self.assertNotIn("secret", str(error))


if __name__ == "__main__":
    unittest.main()
