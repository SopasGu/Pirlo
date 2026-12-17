import unittest

from prompt_metrics import PromptMetrics, aggregate, markdown, summary_lines, utf8_bytes

SECRET = "WORKER_front job 0 sk-do-not-log print(os.environ) call_abc123"


def request(text, tools=1):
    return {"messages": [{"role": "user", "content": text}],
            "tools": [{"type": "function", "function": {"name": "pirlo_execute"}}] * tools}


class PromptMetricsTest(unittest.TestCase):
    def test_counts_utf8_bytes_not_characters(self):
        self.assertEqual(utf8_bytes("é"), 4)  # two quotes plus a two-byte character
        self.assertEqual(utf8_bytes([{"a": 1}]), len('[{"a":1}]'))

    def test_owner_wait_is_separate_from_tool_wait_and_model_time(self):
        metrics = PromptMetrics()
        session = "front#0"
        steps = [("start", 0.0, 0.01), ("after_list", 0.5, 0.52),
                 ("after_request", 30.52, 30.55), ("after_execute", 32.55, 32.56)]
        lines = [metrics.finish(metrics.begin(request(SECRET), "front", phase, session, start), end)
                 for phase, start, end in steps]
        self.assertNotIn("wait", lines[0])
        self.assertIn("tool_wait_s=0.49", lines[1])
        self.assertIn("owner_wait_s=30.00", lines[2])
        self.assertIn("tool_wait_s=2.00", lines[3])
        self.assertIn("fixture_model_ms=30.0", lines[2])
        rows = metrics.rows()
        self.assertEqual([r["phase"] for r in rows], [s[0] for s in steps])
        self.assertEqual(rows[2]["wait"], "owner")

    def test_sessions_do_not_share_waits(self):
        metrics = PromptMetrics()
        metrics.finish(metrics.begin(request("a"), "front", "start", "front#0", 0.0), 1.0)
        turn = metrics.begin(request("a"), "front", "after_list", "front#2", 5.0)
        self.assertNotIn("wait_s", turn)

    def test_aggregates_maxima_per_role_and_phase(self):
        turns = [{"role": "status", "phase": "start", "messages": 1, "message_bytes": 10,
                  "tools": 5, "tool_bytes": 50, "model_s": 0.002},
                 {"role": "status", "phase": "start", "messages": 3, "message_bytes": 7,
                  "tools": 5, "tool_bytes": 60, "model_s": 0.001},
                 {"role": "main", "phase": "start", "messages": 1, "message_bytes": 1,
                  "tools": 2, "tool_bytes": 2, "model_s": 0.0}]
        rows = aggregate(turns)
        self.assertEqual([r["role"] for r in rows], ["main", "status"])
        self.assertEqual((rows[1]["requests"], rows[1]["messages"], rows[1]["message_bytes"],
                          rows[1]["tool_bytes"]), (2, 3, 10, 60))

    def test_reports_never_contain_request_text_or_session_keys(self):
        metrics = PromptMetrics()
        for phase, start in [("start", 0.0), ("after_list", 1.0), ("after_request", 2.0)]:
            metrics.finish(metrics.begin(request(SECRET), "front", phase, "front#0 " + SECRET, start), start + 0.1)
        rows = metrics.rows()
        text = markdown(rows) + "\n".join(summary_lines(rows)) + repr(rows) + repr(metrics.turns)
        for fragment in ["WORKER_", "sk-do-not-log", "print(", "call_abc", "front#0", "pirlo_execute\""]:
            self.assertNotIn(fragment, text)
        self.assertIn("| front | after_request | 1 |", markdown(rows))

    def test_empty_report(self):
        self.assertIn("| none |", markdown([]))


if __name__ == "__main__":
    unittest.main()
