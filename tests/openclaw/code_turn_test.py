import ast
import json
import unittest

import code_turn
from code_turn import Inconclusive, check_output, expected_lines, extract, generate, program, validate

GOOD = """probe("PATCH", "/demo")
probe("GET", "/")
probe("POST", "/demo/ptz/goto/0")
probe("POST", "/demo/ptz/goto/1")
probe("GET", "/demo/snapshot")"""
CALLS = [("PATCH", "/demo"), ("GET", "/"), ("POST", "/demo/ptz/goto/0"),
         ("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]


def reasons(source):
    with unittest.TestCase().assertRaises(Inconclusive) as caught:
        validate(source)
    return caught.exception.reasons


def completion(content, usage=None):
    body = {"choices": [{"message": {"role": "assistant", "content": content}}]}
    if usage:
        body["usage"] = usage
    return body


class ParserTest(unittest.TestCase):
    def test_accepts_the_five_calls(self):
        self.assertEqual(validate(GOOD), CALLS)

    def test_accepts_other_orders_and_comments(self):
        lines = GOOD.splitlines()
        reordered = "\n".join([lines[3], "# move first", lines[4], lines[1], lines[0], lines[2]])
        self.assertEqual(validate(reordered)[:2], [CALLS[3], CALLS[4]])
        snapshot_first = "\n".join([lines[4], lines[3], *lines[:3]])
        self.assertEqual(reasons(snapshot_first), {"snapshot_before_move": 1})

    def test_extracts_fenced_block_and_plain_text(self):
        self.assertEqual(extract("Here:\n```python\n" + GOOD + "\n```\nDone."), GOOD)
        self.assertEqual(extract(GOOD + "\n"), GOOD)

    def test_missing_duplicate_and_unknown_are_inconclusive_not_filled(self):
        lines = GOOD.splitlines()
        self.assertEqual(reasons("\n".join(lines[:4])), {"missing_request": 1})
        self.assertEqual(reasons(GOOD + "\n" + lines[0]), {"duplicate_request": 1})
        self.assertEqual(reasons(GOOD.replace('"/demo/ptz/goto/0"', '"/demo/ptz/goto/2"')),
                         {"unknown_request": 1, "missing_request": 1})
        self.assertEqual(reasons(GOOD.replace('"GET", "/")', '"get", "/")')),
                         {"unknown_request": 1, "missing_request": 1})

    def test_rejects_code_outside_the_subset(self):
        cases = {
            "import os\n" + GOOD: "statement",
            "print('x')\n" + GOOD: "call_shape",
            "x = 1\n" + GOOD: "statement",
            "for m in 'a': pass\n" + GOOD: "statement",
            '"""doc"""\n' + GOOD: "statement",
            GOOD + '\nprobe("GET", "/", 1)': "call_shape",
            GOOD + '\nprobe(method="GET", path="/")': "call_shape",
            GOOD + '\nprobe("GET", f"/{1}")': "call_shape",
            GOOD + '\nprobe("GET", b"/")': "call_shape",
            GOOD + '\napi.probe("GET", "/")': "call_shape",
            GOOD + '\n__import__("os").system("id")': "call_shape",
            GOOD + '\nprobe("GET", "/" + "")': "call_shape",
        }
        for source, reason in cases.items():
            with self.subTest(reason=reason):
                self.assertIn(reason, reasons(source))

    def test_rejects_empty_syntax_and_size(self):
        self.assertEqual(reasons("  \n"), {"empty": 1})
        self.assertEqual(reasons("probe(\"GET\""), {"syntax": 1})
        self.assertEqual(reasons("Sure! Here is the code."), {"syntax": 1})
        self.assertEqual(reasons(GOOD + "\n#" * 30), {"too_long": 1})

    def test_reason_text_is_names_and_counts_only(self):
        try:
            validate('probe("GET", "/secret-path")\nimport os')
        except Inconclusive as error:
            self.assertNotIn("secret", str(error))
            self.assertNotIn("os", str(error).replace("statement", ""))


class GenerateTest(unittest.TestCase):
    def test_single_generation_returns_hash_usage_and_unchanged_lines(self):
        sent = []
        clock = iter([10.0, 22.5])

        def send(url, body, timeout):
            sent.append((url, body, timeout))
            return completion("```python\n" + GOOD + "\n```", {"prompt_tokens": 300, "completion_tokens": 90})

        turn = generate(send=send, clock=lambda: next(clock))
        self.assertEqual(len(sent), 1)
        url, body, timeout = sent[0]
        self.assertTrue(url.startswith("http://127.0.0.1:18893/"))
        self.assertEqual(body["model"], "pirlo-code")
        self.assertEqual(body["grammar"], code_turn.GRAMMAR)
        for method, path in CALLS:
            self.assertNotIn(method, body["grammar"])
            if path != "/":
                self.assertNotIn(path, body["grammar"])
        self.assertLess(timeout, 45)
        self.assertNotIn("WORKER_", json.dumps(body))
        self.assertEqual(turn["source"], GOOD)
        self.assertEqual(turn["usage"], {"prompt_tokens": 300, "completion_tokens": 90})
        self.assertEqual(turn["elapsed_s"], 12.5)
        self.assertEqual(len(turn["sha256"]), 64)

    def test_model_errors_and_bad_replies_are_inconclusive(self):
        def refuse(url, body, timeout):
            raise ConnectionRefusedError("refused")

        with self.assertRaises(Inconclusive) as caught:
            generate(send=refuse)
        self.assertEqual(caught.exception.reasons, {"model_error_ConnectionRefusedError": 1})
        for body in [{}, {"choices": []}, completion(None)]:
            with self.assertRaises(Inconclusive):
                generate(send=lambda url, payload, timeout, body=body: body)
        clock = iter([0.0, 46.0])
        with self.assertRaises(Inconclusive) as caught:
            generate(send=lambda *a: completion(GOOD), clock=lambda: next(clock))
        self.assertEqual(caught.exception.reasons, {"over_time": 1})

    def test_program_appends_generated_lines_after_the_runner(self):
        code = program("PRELUDE\n", GOOD)
        self.assertTrue(code.startswith("PRELUDE\n" + code_turn.PROBE))
        self.assertTrue(code.endswith(GOOD + "\n"))
        ast.parse(code.replace("PRELUDE\n", ""))


class OutputTest(unittest.TestCase):
    def test_matches_statuses_in_generated_order(self):
        order = [CALLS[3], CALLS[4], CALLS[0], CALLS[1], CALLS[2]]
        lines = expected_lines(order)
        self.assertEqual(lines[1:3], ["probe POST /demo/ptz/goto/1 204 other", "probe GET /demo/snapshot 200 jpeg"])
        ok, evidence = check_output({"exit": 0, "output": "\n".join(lines) + "\n"}, order)
        self.assertTrue(ok)
        self.assertEqual(sum(e.startswith("Observed:") for e in evidence), 6)

    def test_wrong_status_or_leaked_text_fails_without_echoing_output(self):
        lines = expected_lines(CALLS)
        allowed = [line.replace("403", "200") if "goto/0" in line else line for line in lines]
        ok, evidence = check_output({"exit": 0, "output": "\n".join(allowed)}, CALLS)
        self.assertFalse(ok)
        self.assertIn("Missing: other preset POST /demo/ptz/goto/0 403 other", evidence)
        ok, evidence = check_output({"exit": 0, "output": "\n".join(lines + ["key sk-live-123"])}, CALLS)
        self.assertFalse(ok)
        self.assertNotIn("sk-live", "\n".join(evidence))
        self.assertIn("unexpected 1", evidence[-1])
        self.assertFalse(check_output("not a dict", CALLS)[0])
        self.assertFalse(check_output({"exit": 1, "output": "\n".join(lines)}, CALLS)[0])


if __name__ == "__main__":
    unittest.main()
