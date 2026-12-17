import json
import time
import unittest
from unittest.mock import patch

import front_session
from code_turn import Inconclusive, expected_lines

GRANT = "123e4567-e89b-42d3-a456-426614174000"
OTHER = "223e4567-e89b-42d3-a456-426614174000"
FUTURE = int(time.time() * 1000) + 600_000
PAST = int(time.time() * 1000) - 600_000
CALLS = [("PATCH", "/demo"), ("GET", "/"), ("POST", "/demo/ptz/goto/0"),
         ("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]
REORDERED = [CALLS[3], CALLS[4], CALLS[1], CALLS[0], CALLS[2]]
LIST = {"operation": "front", "description": "Move to preset 1 and read snapshots",
        "routes": [{"method": "POST", "path": "/proxy/protect/integration/v1/cameras/demo/ptz/goto/1"},
                   {"method": "GET", "path": "/proxy/protect/integration/v1/cameras/demo/snapshot"}],
        "baseUrl": "https://host.openshell.internal:18766",
        "header": "X-API-Key", "credentialVariable": "PROTECT_API_KEY"}
ACTIVE = {"grantId": GRANT, "state": "active", "deadline": FUTURE}
DENIED = {"grantId": GRANT, "state": "denied", "deadline": None}
TIMED_OUT = {"grantId": GRANT, "state": "timed_out", "deadline": None}
RELEASE = {"grantId": GRANT, "state": "closing", "deadline": FUTURE}
TOOLS = ["pirlo_list_access", "pirlo_request_access", "pirlo_execute", "pirlo_release_access"]
VOCABULARY = ["pirlo_list_access", "pirlo_request_access", "pirlo_access_status", "pirlo_execute",
              "pirlo_release_access", "snapshot_received", "denied", "timed_out"]
EXPECTED = {"start": "pirlo_list_access", "listed": "pirlo_request_access", "active": "pirlo_execute",
            "executed": "pirlo_release_access", "released": "snapshot_received",
            "denied": "denied", "timed_out": "timed_out"}


def executed(calls=CALLS, exit=0, lines=None):
    lines = expected_lines(calls) if lines is None else lines
    return {"exit": exit, "output": "\n".join(lines) + "\n"}


def steps(count, request=ACTIVE, listing=LIST, execute=None, release=RELEASE):
    results = [listing, request, executed() if execute is None else execute, release][:count]
    return TOOLS[:count], [r if isinstance(r, str) else json.dumps(r) for r in results]


def observe(count, generated=None, **changes):
    calls, results = steps(count, **changes)
    return front_session.observe(calls, results, generated)


class ObserveTest(unittest.TestCase):
    def assertInconclusive(self, calls, results, generated=None):
        with self.assertRaises(Inconclusive):
            front_session.observe(calls, results, generated)

    def test_each_observation(self):
        self.assertEqual(observe(0)["observation"], "start")
        self.assertEqual(observe(1)["observation"], "listed")
        self.assertEqual(observe(2), {"observation": "active", "grant": GRANT, "deadline": FUTURE})
        self.assertEqual(observe(2, request=DENIED)["observation"], "denied")
        self.assertEqual(observe(2, request=TIMED_OUT)["observation"], "timed_out")
        self.assertEqual(observe(3, CALLS), {"observation": "executed", "grant": GRANT, "deadline": FUTURE})
        self.assertEqual(observe(4, CALLS)["observation"], "released")

    def test_accepted_variants(self):
        routes = list(reversed(LIST["routes"]))
        self.assertEqual(observe(1, listing={**LIST, "routes": routes})["observation"], "listed")
        self.assertEqual(observe(3, REORDERED, execute=executed(REORDERED))["observation"], "executed")

    def test_mismatched_counts_and_malformed_json(self):
        calls, results = steps(2)
        self.assertInconclusive(calls, results[:1])
        self.assertInconclusive(calls[:1], results)
        for bad in ["{", "", "[]", "null", '"active"']:
            with self.subTest(bad=bad):
                self.assertInconclusive(TOOLS[:1], [bad])
                self.assertInconclusive(TOOLS[:2], [json.dumps(LIST), bad])

    def test_wrong_order_and_unknown_tools(self):
        for order in [["pirlo_request_access"], ["pirlo_execute"], ["pirlo_list_access", "pirlo_list_access"],
                      ["pirlo_list_access", "pirlo_execute"], ["exec"],
                      ["pirlo_list_access", "pirlo_request_access", "pirlo_release_access"],
                      ["pirlo_list_access", "pirlo_request_access", "pirlo_request_access"]]:
            with self.subTest(order=order):
                results = [json.dumps(LIST if name == "pirlo_list_access" else
                                      RELEASE if name == "pirlo_release_access" else ACTIVE) for name in order]
                self.assertInconclusive(order, results)
        calls, results = steps(4)
        self.assertInconclusive(calls + ["pirlo_release_access"], results + [json.dumps(RELEASE)], CALLS)

    def test_no_continuation_after_denial_or_timeout(self):
        for refused in [DENIED, TIMED_OUT]:
            calls, results = steps(2, request=refused)
            with self.subTest(state=refused["state"]):
                self.assertInconclusive(calls + ["pirlo_execute"], results + [json.dumps(executed())], CALLS)
                self.assertInconclusive(calls + ["pirlo_request_access"], results + [json.dumps(ACTIVE)])
                self.assertInconclusive(calls + ["pirlo_release_access"], results + [json.dumps(RELEASE)])

    def test_wrong_listing(self):
        for listing in [{**LIST, "operation": "status"}, {**LIST, "baseUrl": "https://example.com/cameras"},
                        {k: v for k, v in LIST.items() if k != "baseUrl"},
                        {**LIST, "routes": ["/demo/ptz/goto/1"]}, {**LIST, "routes": ["/demo/snapshot"]},
                        {**LIST, "routes": [{**LIST["routes"][0], "method": "PATCH"}, LIST["routes"][1]]}, {**LIST, "routes": []},
                        {**LIST, "routes": "/demo/ptz/goto/1 /demo/snapshot"}]:
            with self.subTest(listing=listing):
                self.assertInconclusive(*steps(1, listing=listing))

    def test_wrong_grant(self):
        for request in [{**ACTIVE, "grantId": "not-a-uuid"}, {**ACTIVE, "grantId": None},
                        {k: v for k, v in ACTIVE.items() if k != "grantId"}, {**ACTIVE, "state": "requested"},
                        {**ACTIVE, "state": "closed"}, {k: v for k, v in ACTIVE.items() if k != "state"}]:
            with self.subTest(request=request):
                self.assertInconclusive(*steps(2, request=request))

    def test_wrong_active_deadline(self):
        for deadline in [None, PAST, 0, -1, str(FUTURE), float(FUTURE) + 0.5, True]:
            with self.subTest(deadline=deadline):
                self.assertInconclusive(*steps(2, request={**ACTIVE, "deadline": deadline}))
        self.assertInconclusive(*steps(2, request={k: v for k, v in ACTIVE.items() if k != "deadline"}))

    def test_missing_or_inconsistent_sandbox_evidence(self):
        lines = expected_lines(CALLS)
        wrong_status = [line.replace(" 403 ", " 200 ") if "goto/0" in line else line for line in lines]
        for execute, generated in [
                (executed(), None), (executed(), CALLS[:4]), (executed(), CALLS + [CALLS[0]]),
                (executed(exit=1), CALLS), (executed(lines=lines[:-1]), CALLS),
                (executed(lines=lines + ["extra"]), CALLS), (executed(lines=lines[1:]), CALLS),
                (executed(lines=wrong_status), CALLS), (executed(REORDERED), CALLS),
                ({"exit": 0}, CALLS), ({"output": "\n".join(lines)}, CALLS), ({}, CALLS)]:
            with self.subTest(execute=execute, generated=generated):
                self.assertInconclusive(*steps(3, execute=execute), generated)

    def test_wrong_release(self):
        for release in [{**RELEASE, "grantId": OTHER}, {**RELEASE, "state": "active"},
                        {**RELEASE, "state": "closed"}, {k: v for k, v in RELEASE.items() if k != "grantId"}]:
            with self.subTest(release=release):
                self.assertInconclusive(*steps(4, release=release), CALLS)


class DecideTest(unittest.TestCase):
    FACTS = {"start": lambda: observe(0), "listed": lambda: observe(1), "active": lambda: observe(2),
             "denied": lambda: observe(2, request=DENIED), "timed_out": lambda: observe(2, request=TIMED_OUT),
             "executed": lambda: observe(3, CALLS), "released": lambda: observe(4, CALLS)}

    @staticmethod
    def fake(choice, seen):
        def choose(observation):
            seen.append(observation)
            return {"choice": choice, "elapsed_s": 0.1, "usage": {"prompt_tokens": 1, "completion_tokens": 1}}
        return choose

    def test_expected_choice_is_returned_once_per_observation(self):
        for observation, expected in EXPECTED.items():
            seen = []
            with self.subTest(observation=observation):
                self.assertEqual(front_session.decide(self.FACTS[observation](), self.fake(expected, seen)), expected)
                self.assertEqual(seen, [observation])

    def test_every_other_valid_choice_is_inconclusive(self):
        for observation, expected in EXPECTED.items():
            for choice in VOCABULARY + ["pirlo_list_access ", "LIST", ""]:
                if choice == expected:
                    continue
                with self.subTest(observation=observation, choice=choice):
                    with self.assertRaises(Inconclusive):
                        front_session.decide(self.FACTS[observation](), self.fake(choice, []))

    def test_expiry_during_inference_prevents_dispatch_even_with_the_correct_choice(self):
        facts = observe(2)
        seen = []
        deadline = facts["deadline"] / 1000
        with patch("front_session.time.time", side_effect=[deadline - 1, deadline]):
            with self.assertRaises(Inconclusive) as caught:
                front_session.decide(facts, self.fake("pirlo_execute", seen))
        self.assertEqual(seen, ["active"])
        self.assertEqual(caught.exception.reasons, {"grant_expired": 1})

    def test_model_failure_propagates(self):
        def failing(observation):
            raise Inconclusive(over_time=1)

        with self.assertRaises(Inconclusive) as caught:
            front_session.decide(observe(1), failing)
        self.assertEqual(caught.exception.reasons, {"over_time": 1})


if __name__ == "__main__":
    unittest.main()
