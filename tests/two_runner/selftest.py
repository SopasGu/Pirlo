#!/usr/bin/env python3
"""Offline self-test for probe.py on one machine, with no tailnet and no credentials.

A small forwarder stands in for the tailnet policy: the agent dials a "view" loopback
address, and only the ports the case allows are forwarded to control on another
loopback address. This exercises the probe's logic and its failure cases. It does not
test Tailscale, the policy file or two separate machines.
"""
import os
import socket
import sys
import threading
from unittest.mock import patch

from probe import DENIED, PERMITTED, TAGS, Control, agent, check_bind, digest, identity

RUN = "1234-1"
FAST = {"timeout": 1.0, "wait": 3.0, "final_wait": 2.0}


class Policy:
    """Forward `ports` from view to target; stop forwarding the permitted port after `limit` connections."""

    def __init__(self, view, target, ports, limit=None):
        self.view, self.target, self.limit, self.count, self.servers = view, target, limit, 0, []
        for port in ports:
            server = socket.create_server((view, port))
            server.settimeout(0.5)
            self.servers.append(server)
            threading.Thread(target=self._accept, args=(server, port), daemon=True).start()

    def _accept(self, server, port):
        while True:
            try:
                client, _ = server.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            if port == PERMITTED:
                self.count += 1
                if self.limit is not None and self.count >= self.limit:
                    server.close()  # later connections are refused: connectivity lost
            threading.Thread(target=self._forward, args=(client, port), daemon=True).start()

    def _forward(self, client, port):
        try:
            upstream = socket.create_connection((self.target, port), timeout=2,
                                                source_address=(self.view, 0))
        except OSError:
            client.close()
            return
        pumps = [threading.Thread(target=pump, args=pair) for pair in [(client, upstream), (upstream, client)]]
        for thread in pumps:
            thread.start()
        for thread in pumps:
            thread.join(5)
        client.close()
        upstream.close()

    def close(self):
        for server in self.servers:
            server.close()


def pump(source, sink):
    try:
        while data := source.recv(4096):
            sink.sendall(data)
    except OSError:
        pass
    finally:
        try:
            sink.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def fake_peer(address):
    """Something on the permitted port that does not know the nonce."""
    server = socket.create_server((address, PERMITTED))

    def answer():
        server.settimeout(0.5)
        while True:
            try:
                conn, _ = server.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            with conn:
                conn.recv(256)
                conn.sendall(f"PERMITTED {RUN} {digest(RUN, 'guess')}\n".encode())
    threading.Thread(target=answer, daemon=True).start()
    return server


def network_case(n, control_run=RUN, skip=(), forward=(PERMITTED,), limit=None, fake=False):
    target, view = f"127.0.{n}.1", f"127.0.{n}.2"
    policy = Policy(view, target, forward, limit)
    control, server, result = None, None, {}
    if fake:
        server = fake_peer(target)
    else:
        control = Control(target, control_run, skip=skip, wait=8.0)
        thread = threading.Thread(target=lambda: result.update(control.serve()))
        thread.start()
    report = agent(view, RUN, **FAST)
    if control:
        thread.join(15)
    if server:
        server.close()
    policy.close()
    return report["verdict"], result.get("verdict", "absent"), report["problems"] + result.get("problems", [])


def status(role, run=RUN, suffix="lab.example.ts.net", tags=None, peers=()):
    me = {"HostName": f"pirlo-{role}-{run}", "Tags": tags or [TAGS[role]], "TailscaleIPs": ["100.64.0.1"]}
    return {"CurrentTailnet": {"MagicDNSSuffix": suffix}, "Self": me,
            "Peer": {str(i): peer for i, peer in enumerate(peers)}}


CONTROL_PEER = {"HostName": f"pirlo-control-{RUN}", "Tags": [TAGS["control"]], "TailscaleIPs": ["100.64.0.2"]}
OLD_CONTROL = {"HostName": "pirlo-control-999-1", "Tags": [TAGS["control"]], "TailscaleIPs": ["100.64.0.3"]}
PERSONAL = {"HostName": "laptop", "TailscaleIPs": ["100.64.0.4"]}


def identity_case(state, role="agent"):
    problems, _, peer = identity(state, role, RUN, "lab.example.ts.net")
    return ("pass" if not problems else "fail"), ("found" if peer else "none")


def bind_refused(address, real):
    try:
        check_bind(address, real)
        return "accepted"
    except ValueError:
        return "refused"


def local_error():
    # A local routing error cannot provide evidence of a remote policy decision.
    connect = socket.create_connection

    def broken(address, *args, **kwargs):
        if address == ("127.0.7.2", 17670):
            raise OSError("synthetic local error")
        return connect(address, *args, **kwargs)

    with patch.object(socket, "create_connection", broken):
        return network_case(7)[:2]


CASES = [
    ("permitted once, decoys live and denied, permitted again", lambda: network_case(1)[:2], ("pass", "pass")),
    ("fake peer on the permitted port", lambda: network_case(2, fake=True)[:2], ("fail", "absent")),
    ("control from another run", lambda: network_case(3, control_run="999-1")[:2], ("fail", "fail")),
    ("connectivity lost after the denial probes", lambda: network_case(4, limit=3)[:2], ("fail", "fail")),
    ("a decoy listener is missing", lambda: network_case(5, skip=(17670,))[:2], ("fail", "fail")),
    ("policy lets the agent reach the decoys",
     lambda: network_case(6, forward=(PERMITTED, *DENIED))[:2], ("fail", "fail")),
    ("local connection error is inconclusive", local_error, ("fail", "fail")),
    ("identity: ambiguous peer", lambda: identity_case(status("agent", peers=[CONTROL_PEER, CONTROL_PEER])),
     ("fail", "none")),
    ("identity: agent sees this run's control", lambda: identity_case(status("agent", peers=[CONTROL_PEER])),
     ("pass", "found")),
    ("identity: only another run's control is visible",
     lambda: identity_case(status("agent", peers=[OLD_CONTROL])), ("fail", "none")),
    ("identity: the peer has not joined yet", lambda: identity_case(status("agent")), ("pass", "none")),
    ("identity: extra tagged runner from an older run",
     lambda: identity_case(status("agent", peers=[CONTROL_PEER, OLD_CONTROL])), ("fail", "none")),
    ("identity: the peer is a subnet router",
     lambda: identity_case(status("agent", peers=[dict(CONTROL_PEER, PrimaryRoutes=["192.0.2.0/24"])])), ("fail", "none")),
    ("identity: the peer advertises an exit node",
     lambda: identity_case(status("agent", peers=[dict(CONTROL_PEER, ExitNodeOption=True)])), ("fail", "none")),
    ("identity: the peer is the runner itself",
     lambda: identity_case(status("agent", peers=[dict(CONTROL_PEER, TailscaleIPs=["100.64.0.1"])])), ("fail", "found")),
    ("identity: wrong tailnet", lambda: identity_case(status("agent", suffix="home.example.ts.net",
                                                             peers=[CONTROL_PEER])), ("fail", "found")),
    ("identity: an untagged personal device is visible",
     lambda: identity_case(status("agent", peers=[CONTROL_PEER, PERSONAL])), ("fail", "none")),
    ("identity: node holds both tags",
     lambda: identity_case(status("agent", tags=list(TAGS.values()), peers=[CONTROL_PEER])), ("fail", "found")),
    ("bind: public address offline", lambda: (bind_refused("0.0.0.0", False),), ("refused",)),
    ("bind: non-tailnet address in real mode", lambda: (bind_refused("10.1.0.4", True),), ("refused",)),
]


def main():
    rows, failed = [], 0
    for name, run, expected in CASES:
        try:
            got = tuple(run())
        except Exception as error:  # a crash is a failed case, not a pass
            got = (f"error: {type(error).__name__}",)
        ok = got == expected
        failed += not ok
        rows.append(f"| {name} | {' / '.join(expected)} | {' / '.join(got)} | {'ok' if ok else 'MISMATCH'} |")
    text = "\n".join([
        f"### Two-runner preflight · offline self-test · {'PASS' if not failed else 'FAIL'}", "",
        "**OFFLINE run on one machine: no tailnet, no Tailscale policy and no second runner tested.** "
        "Network cases show agent / control verdicts; identity cases show checks / peer.", "",
        "| Case | Expected | Got | |", "| --- | --- | --- | --- |", *rows, ""])
    print(text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(text + "\n")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
