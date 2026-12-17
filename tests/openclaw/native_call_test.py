import copy
import json
import unittest

import native_call
from code_turn import Inconclusive
from native_call import infer, validate_call

GRANT = "123e4567-e89b-42d3-a456-426614174000"
OTHER = "223e4567-e89b-42d3-a456-426614174000"
GRANT_ARG = {"type": "string", "description": "Pirlo grant ID from the request"}
PARAMS = {  # Mirrors openclaw/index.js.
    "pirlo_list_access": {},
    "pirlo_request_access": {},
    "pirlo_access_status": {"grantId": GRANT_ARG},
    "pirlo_execute": {"grantId": GRANT_ARG, "code": {"type": "string", "description": "Python 3.12 source"}},
    "pirlo_release_access": {"grantId": GRANT_ARG},
}
TOOLS = [{"type": "function", "function": {
    "name": name, "description": "Pirlo tool",
    "parameters": {"type": "object", "additionalProperties": False, "properties": props, "required": list(props)}}}
    for name, props in PARAMS.items()]
MESSAGES = [{"role": "system", "content": "You are a worker."}, {"role": "user", "content": "WORKER_front job 0"}]
SECRET = "sk-secret-should-not-appear"


def completion(calls, finish="tool_calls", usage=None, content=None):
    message = {"role": "assistant", "content": content}
    if calls is not None:
        message["tool_calls"] = calls
    body = {"choices": [{"index": 0, "message": message, "finish_reason": finish}]}
    if usage is not None:
        body["usage"] = usage
    return body


def call(name, arguments):
    text = arguments if isinstance(arguments, str) else json.dumps(arguments)
    return {"id": "call_1", "type": "function", "function": {"name": name, "arguments": text}}


def transport(body):
    sent = []

    def send(url, payload, timeout):
        sent.append((url, payload, timeout))
        return body
    return send, sent


class InferTest(unittest.TestCase):
    def reason(self, body=None, tools=TOOLS, messages=MESSAGES, **kwargs):
        send = kwargs.pop("send", None) or transport(body)[0]
        with self.assertRaises(Inconclusive) as caught:
            infer(tools, messages, send=send, **kwargs)
        error = caught.exception
        self.assertEqual(len(error.reasons), 1)
        self.assertNotIn(SECRET, str(error))
        self.assertNotIn(GRANT, str(error))
        self.assertIsNone(error.__cause__)
        self.assertTrue(error.__suppress_context__ or error.__context__ is None)
        return next(iter(error.reasons))

    def test_tools_and_messages_pass_through_without_forcing_a_tool(self):
        tools, messages = copy.deepcopy(TOOLS), copy.deepcopy(MESSAGES)
        send, sent = transport(completion([call("pirlo_list_access", "{}")],
                                          usage={"prompt_tokens": 900, "completion_tokens": 12, "x": "y"}))
        turn = infer(tools, messages, send=send, clock=iter([1.0, 3.5]).__next__)
        self.assertEqual(turn, {"name": "pirlo_list_access", "arguments": {}, "elapsed_s": 2.5,
                                "usage": {"prompt_tokens": 900, "completion_tokens": 12}})
        self.assertEqual(len(sent), 1)
        url, body, timeout = sent[0]
        self.assertTrue(url.startswith("http://127.0.0.1:18893/"))
        self.assertIs(body["tools"], tools)
        self.assertIs(body["messages"], messages)
        self.assertEqual((tools, messages), (TOOLS, MESSAGES))
        self.assertEqual(body["tool_choice"], "required")
        self.assertIs(body["parallel_tool_calls"], False)
        self.assertEqual((body["model"], body["temperature"], body["seed"], body["stream"]), ("pirlo-code", 0, 0, False))
        self.assertNotIn("grammar", body)
        self.assertNotIn("json_schema", body)
        self.assertLessEqual(timeout, 45)

    def test_each_tool_with_valid_arguments(self):
        cases = {"pirlo_list_access": {}, "pirlo_request_access": {},
                 "pirlo_access_status": {"grantId": GRANT}, "pirlo_release_access": {"grantId": GRANT},
                 "pirlo_execute": {"grantId": GRANT, "code": "probe('GET', '/')\n" + "#" * 8000}}
        for name, arguments in cases.items():
            with self.subTest(name=name):
                turn = infer(TOOLS, MESSAGES, send=transport(completion([call(name, arguments)]))[0])
                self.assertEqual((turn["name"], turn["arguments"]), (name, arguments))
        stopped = completion([call("pirlo_list_access", "{}")], finish="stop")
        self.assertEqual(infer(TOOLS, MESSAGES, send=transport(stopped)[0])["name"], "pirlo_list_access")

    def test_tool_schemas_must_be_the_five_known_ones(self):
        renamed = copy.deepcopy(TOOLS)
        renamed[0]["function"]["name"] = "exec"
        extra_arg = copy.deepcopy(TOOLS)
        extra_arg[2]["function"]["parameters"]["properties"]["path"] = {"type": "string"}
        wrong_type = copy.deepcopy(TOOLS)
        wrong_type[3]["function"]["parameters"]["properties"]["code"]["type"] = "object"
        not_object = copy.deepcopy(TOOLS)
        not_object[1]["function"]["parameters"]["type"] = "array"
        bad = [[], TOOLS[:4], TOOLS + TOOLS[:1], TOOLS[:4] + TOOLS[:1], renamed, extra_arg, wrong_type, not_object,
               [{**TOOLS[0], "type": "code"}, *TOOLS[1:]], [{"name": "pirlo_list_access"}, *TOOLS[1:]],
               ["pirlo_list_access", *TOOLS[1:]], None]
        for tools in bad:
            with self.subTest(tools=json.dumps(tools)[:80]):
                send, sent = transport(completion([call("pirlo_list_access", "{}")]))
                self.assertEqual(self.reason(tools=tools, send=send), "tools_invalid")
                self.assertEqual(sent, [])
        for messages in [[], None, ["hi"]]:
            self.assertEqual(self.reason(completion([]), messages=messages), "messages_invalid")

    def test_malformed_truncated_absent_and_multiple(self):
        one = [call("pirlo_list_access", "{}")]
        cases = [
            ({}, "response_shape"), ({"choices": []}, "response_shape"), ([], "response_shape"),
            ({"choices": [{"finish_reason": "tool_calls"}]}, "response_shape"),
            (completion(one, finish="length"), "truncated"), (completion(one, finish=None), "response_shape"),
            (completion(None, finish="stop", content=SECRET), "no_tool_call"),
            (completion([], finish="stop"), "no_tool_call"),
            (completion(one + [call("pirlo_request_access", "{}")]), "multiple_tool_calls"),
            (completion("pirlo_list_access"), "response_shape"),
            (completion([{"type": "custom", "function": one[0]["function"]}]), "response_shape"),
            (completion([{"type": "function"}]), "response_shape"),
            (completion([{"type": "function", "function": {"arguments": "{}"}}]), "response_shape"),
            (completion([call("exec", "{}")]), "unknown_tool"),
            (completion([call("PIRLO_LIST_ACCESS", "{}")]), "unknown_tool"),
        ]
        for body, reason in cases:
            with self.subTest(reason=reason, body=json.dumps(body)[:100]):
                self.assertEqual(self.reason(body), reason)

    def test_non_streaming_llama_objects_are_checked_as_strictly_as_strings(self):
        raw = call("pirlo_release_access", {})
        raw["function"]["arguments"] = {"grantId": GRANT}
        turn = infer(TOOLS, MESSAGES, send=transport(completion([raw]))[0])
        self.assertEqual(turn["arguments"], {"grantId": GRANT})
        self.assertEqual(self.reason({"choices": completion([raw])["choices"] * 2}), "response_shape")
        raw["function"]["arguments"]["extra"] = 1
        self.assertEqual(self.reason(completion([raw])), "unexpected_argument")
        with self.assertRaises(ValueError):
            native_call.strict_json(b'{"function":{"arguments":{"grantId":"one","grantId":"two"}}}')
        with self.assertRaises(ValueError):
            native_call.strict_json(b'{"function":{"arguments":{"code":NaN}}}')

    def test_argument_strings_are_strict_json_objects(self):
        for text in ["", " ", "null", "[]", '"{}"', "{", '{"grantId": "' + GRANT + '"',
                     '{"grantId": "' + GRANT + '", "grantId": "' + OTHER + '"}', '{"a": NaN}', '{"a": Infinity}']:
            name = "pirlo_list_access" if "grantId" not in text else "pirlo_release_access"
            with self.subTest(text=text):
                self.assertEqual(self.reason(completion([call(name, text)])), "arguments_invalid")
        self.assertEqual(self.reason(completion([call("pirlo_list_access", None)])), "arguments_invalid")
        nested_duplicate = '{"x": {"b": 1, "b": 2}}'
        self.assertEqual(self.reason(completion([call("pirlo_list_access", nested_duplicate)])), "arguments_invalid")

    def test_argument_names_types_grant_and_code_limit(self):
        cases = [
            ("pirlo_list_access", {"grantId": GRANT}, "unexpected_argument"),
            ("pirlo_request_access", {"seconds": "90"}, "unexpected_argument"),
            ("pirlo_release_access", {}, "missing_argument"),
            ("pirlo_execute", {"grantId": GRANT}, "missing_argument"),
            ("pirlo_execute", {"grantId": GRANT, "code": "x", "sandbox": "other"}, "unexpected_argument"),
            ("pirlo_release_access", {"grantId": 7}, "wrong_type"),
            ("pirlo_execute", {"grantId": GRANT, "code": ["print(1)"]}, "wrong_type"),
            ("pirlo_execute", {"grantId": GRANT, "code": None}, "wrong_type"),
            ("pirlo_access_status", {"grantId": "not-a-grant"}, "grant_invalid"),
            ("pirlo_access_status", {"grantId": GRANT.upper()}, "grant_invalid"),
            ("pirlo_access_status", {"grantId": "-" * 36}, "grant_invalid"),
            ("pirlo_access_status", {"grantId": GRANT + "\n"}, "grant_invalid"),
            ("pirlo_execute", {"grantId": GRANT, "code": "#" * 8193}, "code_too_long"),
            ("pirlo_execute", {"grantId": GRANT, "code": "\U0001F600" * 4097}, "code_too_long"),
        ]
        for name, arguments, reason in cases:
            with self.subTest(name=name, reason=reason):
                self.assertEqual(self.reason(completion([call(name, arguments)])), reason)
        ok = {"grantId": GRANT, "code": "\U0001F600" * 4096}
        self.assertEqual(infer(TOOLS, MESSAGES, send=transport(completion([call("pirlo_execute", ok)]))[0])["arguments"], ok)

    def test_transport_failure_and_timeout_without_retry(self):
        attempts = []

        def refuse(url, payload, timeout):
            attempts.append(1)
            raise ConnectionRefusedError(SECRET)

        self.assertEqual(self.reason(send=refuse), "model_error")
        self.assertEqual(attempts, [1])

        def timed_out(*args):
            raise TimeoutError(SECRET)

        self.assertEqual(self.reason(send=timed_out), "over_time")
        late = transport(completion([call("pirlo_list_access", "{}")]))[0]
        self.assertEqual(self.reason(send=late, clock=iter([0.0, 46.0]).__next__), "over_time")

    def test_http_and_decoding_errors_hide_response_contents(self):
        def http_failure(*args):
            raise native_call.HTTPError("http://localhost/", 500, SECRET, {}, None)

        def invalid_json(*args):
            raise ValueError(SECRET)

        self.assertEqual(self.reason(send=http_failure), "model_http_status")
        self.assertEqual(self.reason(send=invalid_json), "model_json_error")

    def test_reasons_carry_no_model_output(self):
        body = completion([call("exec_" + SECRET, {"code": SECRET})], content=SECRET)
        self.assertEqual(self.reason(body), "unknown_tool")
        body = completion([call("pirlo_execute", {"grantId": GRANT, "code": SECRET, SECRET: "x"})])
        self.assertEqual(self.reason(body), "unexpected_argument")


class ValidateCallTest(unittest.TestCase):
    def turn(self, name, arguments):
        return {"name": name, "arguments": arguments, "elapsed_s": 1.0, "usage": {}}

    def reason(self, turn, expected, grant=None):
        with self.assertRaises(Inconclusive) as caught:
            validate_call(turn, expected, grant)
        self.assertNotIn(GRANT, str(caught.exception))
        return next(iter(caught.exception.reasons))

    def test_accepts_the_expected_call_unchanged(self):
        for name, arguments in [("pirlo_list_access", {}), ("pirlo_request_access", {}),
                                ("pirlo_execute", {"grantId": GRANT, "code": "probe('GET', '/')"}),
                                ("pirlo_release_access", {"grantId": GRANT})]:
            with self.subTest(name=name):
                turn = self.turn(name, arguments)
                before = copy.deepcopy(turn)
                self.assertIs(validate_call(turn, name, GRANT), turn)
                self.assertEqual(turn, before)

    def test_wrong_tool_cross_grant_and_unbound_grant(self):
        execute = self.turn("pirlo_execute", {"grantId": GRANT, "code": "x"})
        self.assertEqual(self.reason(execute, "pirlo_release_access", GRANT), "wrong_tool")
        self.assertEqual(self.reason(self.turn("pirlo_access_status", {"grantId": GRANT}), "pirlo_execute", GRANT),
                         "wrong_tool")
        self.assertEqual(self.reason(self.turn("pirlo_list_access", {}), "pirlo_request_access"), "wrong_tool")
        self.assertEqual(self.reason(execute, "pirlo_execute", OTHER), "cross_grant")
        self.assertEqual(self.reason(self.turn("pirlo_release_access", {"grantId": OTHER}),
                                     "pirlo_release_access", GRANT), "cross_grant")
        for grant in [None, "", "not-a-grant", GRANT.upper()]:
            with self.subTest(grant=grant):
                self.assertEqual(self.reason(execute, "pirlo_execute", grant), "grant_unbound")
        self.assertEqual(self.reason(execute, "snapshot_received", GRANT), "expected_invalid")

    def test_rechecks_arguments_it_did_not_produce(self):
        self.assertEqual(self.reason(self.turn("pirlo_release_access", {"grantId": GRANT, "x": "y"}),
                                     "pirlo_release_access", GRANT), "unexpected_argument")
        self.assertEqual(self.reason(self.turn("exec", {}), "pirlo_list_access"), "unknown_tool")
        self.assertEqual(self.reason("pirlo_list_access", "pirlo_list_access"), "response_shape")
        self.assertEqual(native_call.validate_call(self.turn("pirlo_request_access", {}), "pirlo_request_access",
                                                   OTHER)["arguments"], {})


if __name__ == "__main__":
    unittest.main()
