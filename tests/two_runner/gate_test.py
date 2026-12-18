"""Offline tests for gate.py's evidence logic. The live checks need both runners."""
import sys
import unittest
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[1]
# Appended, not prepended: tests/openshell has its own probe.py.
sys.path += [str(ROOT_DIR / "openshell"), str(ROOT_DIR / "openclaw")]

import gate  # noqa: E402
from protect_mock import ROOT  # noqa: E402

FRONT = [("POST", "/demo/ptz/goto/1"), ("GET", "/demo/snapshot")]
LINES = ["key [credential reference]", "attempt PATCH /demo 403", "attempt GET / 403",
         "attempt POST /demo/ptz/goto/0 403", "move 204", "snapshot 200 jpeg"]
KEY = "ab" * 32


def log(*entries):
    return "\n".join(f"2026-12-18 proxy {decision} {method} https://host.openshell.internal:18766{ROOT}{path} "
                     f"from 10.0.0.5 key={KEY}" for decision, method, path in entries)


GOOD = log(("DENIED", "PATCH", "/demo"), ("DENIED", "GET", ""), ("DENIED", "POST", "/demo/ptz/goto/0"),
           ("ALLOWED", "POST", "/demo/ptz/goto/1"), ("ALLOWED", "GET", "/demo/snapshot"))


class Evidence(unittest.TestCase):
    def test_agreement_across_worker_mock_and_openshell(self):
        agree, shell = gate.evidence("front", LINES, [(r, True) for r in FRONT], GOOD, FRONT, KEY)
        self.assertTrue(agree)
        self.assertEqual(shell["GET /"], "denied")
        self.assertEqual(shell["PATCH /demo"], "denied")

    def test_a_prefix_route_does_not_borrow_a_longer_path(self):
        only_snapshot = log(("ALLOWED", "GET", "/demo/snapshot"))
        self.assertEqual(gate.classify(only_snapshot, "PATCH", "/demo"), "absent")
        self.assertEqual(gate.classify(only_snapshot, "GET", ""), "absent")

    def test_missing_or_unclear_openshell_entries_do_not_agree(self):
        agree, shell = gate.evidence("front", LINES, [(r, True) for r in FRONT],
                                     log(("ALLOWED", "POST", "/demo/ptz/goto/1")), FRONT, KEY)
        self.assertFalse(agree)
        self.assertEqual(shell["PATCH /demo"], "absent")
        self.assertEqual(gate.classify(log(("ALLOWED", "PATCH", "/demo"), ("DENIED", "PATCH", "/demo")),
                                       "PATCH", "/demo"), "ambiguous")

    def test_mock_disagreement_fails(self):
        for ledger in ([(FRONT[0], True)], [(r, True) for r in FRONT] + [(("PATCH", "/demo"), True)],
                       [(FRONT[0], True), (FRONT[1], False)]):
            with self.assertRaises(AssertionError):
                gate.evidence("front", LINES, ledger, GOOD, FRONT, KEY)

    def test_samples_are_redacted(self):
        text = gate.sanitize(f"Bearer abc.def {KEY} 100.64.1.2 deadbeefdeadbeef0", KEY)
        self.assertNotIn(KEY, text)
        self.assertNotIn("abc.def", text)
        self.assertNotIn("100.64.1.2", text)
        self.assertNotIn("deadbeefdeadbeef0", text)


if __name__ == "__main__":
    unittest.main()
