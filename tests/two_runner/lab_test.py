"""Offline tests for lab.py: no tailnet, fake `tailscale status` documents."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import lab

RUN = "7-1"
SUFFIX = "lab.example.ts.net"


def status(peer_role="agent", run=RUN, online=True, extra=False, self_role="control"):
    def node(role, ip, run_id=run):
        return {"HostName": f"pirlo-{role}-{run_id}", "Tags": [f"tag:pirlo-{role}"],
                "TailscaleIPs": [ip, "fd7a:115c:a1e0::1"], "Online": online}
    doc = {"CurrentTailnet": {"MagicDNSSuffix": SUFFIX}, "Self": node(self_role, "100.64.0.1"),
           "Peer": {"a": node(peer_role, "100.64.0.2")} if peer_role else {}}
    if extra:
        doc["Peer"]["b"] = node("agent", "100.64.0.3", "8-1")
    return doc


@mock.patch.dict(os.environ, {"TS_LAB_DNS_SUFFIX": SUFFIX})
class Addresses(unittest.TestCase):
    def test_writes_private_files_without_printing_addresses(self):
        with tempfile.TemporaryDirectory() as out, mock.patch("builtins.print") as said:
            lab.addresses(RUN, out, 1, lambda: status())
            self.assertEqual(Path(out, "control").read_text(), "100.64.0.1")
            self.assertEqual(Path(out, "agent").read_text(), "100.64.0.2")
            self.assertEqual(Path(out, "agent").stat().st_mode & 0o777, 0o600)
            self.assertNotIn("100.", str(said.call_args_list))

    def test_refuses_wrong_or_extra_peers(self):
        for doc in (status(peer_role="control"), status(run="9-1"), status(extra=True)):
            with tempfile.TemporaryDirectory() as out, self.assertRaises(SystemExit):
                lab.addresses(RUN, out, 1, lambda: doc)
            self.assertFalse(Path(out, "agent").exists())

    def test_refuses_when_the_agent_never_joins(self):
        with tempfile.TemporaryDirectory() as out, mock.patch("time.sleep"), \
                mock.patch("time.monotonic", side_effect=[0, 0, 5]), self.assertRaises(SystemExit):
            lab.addresses(RUN, out, 1, lambda: status(peer_role=None))


@mock.patch.dict(os.environ, {"TS_LAB_DNS_SUFFIX": SUFFIX})
class Hold(unittest.TestCase):
    def agent(self, **kw):
        return status(self_role="agent", peer_role="control", **kw)

    def test_returns_when_control_marks_the_lab_finished(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp, "done")
            calls = []

            def current():
                calls.append(1)
                if len(calls) == 2:
                    marker.touch()
                return self.agent()
            lab.hold(RUN, marker, 60, current, pause=0)
            self.assertEqual(len(calls), 2)

    def test_stops_when_control_goes_offline_or_disappears(self):
        for doc in (self.agent(online=False), status(self_role="agent", peer_role=None)):
            with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit) as stop:
                lab.hold(RUN, Path(tmp, "done"), 60, lambda: doc, pause=0)
            self.assertIn("left the tailnet", str(stop.exception))

    def test_stops_on_an_unexpected_peer(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit) as stop:
            lab.hold(RUN, Path(tmp, "done"), 60, lambda: self.agent(extra=True), pause=0)
        self.assertIn("unexpected peers", str(stop.exception))


if __name__ == "__main__":
    unittest.main()
