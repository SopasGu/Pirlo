#!/usr/bin/env python3
"""Stage 5 network preflight between two GitHub-hosted runners.

control  serves the one permitted channel (TCP 18767) and live decoy listeners on the
         ports the agent must not reach. It binds only its own tailnet address, or a
         loopback address in the offline self-test.
agent    checks that the permitted channel answers for this run, that every decoy is
         live (as control reports) yet unreachable, and that the permitted channel still
         answers afterwards, which rules out a control outage passing as a denial.

Probes carry only the run ID, random nonces and port numbers. No tokens, keys, IP
addresses or Pirlo traffic are sent or reported. This checks network reachability
only; it is not the hardware gate.
"""
import argparse
import hashlib
import ipaddress
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time

PERMITTED = 18767
DENIED = {17670: "OpenShell management", 18766: "mock Protect", 18768: "owner proxy"}
TAGS = {"control": "tag:pirlo-control", "agent": "tag:pirlo-agent"}
LINE = 256
TAILNET = ipaddress.ip_network("100.64.0.0/10")
UNTESTED = ("Not tested by this preflight (hardware gate): the agent cannot approve, attach "
            "or export credentials; both workers' allowed and denied operations; revocation; "
            "outage, restart and failed cleanup; agreement of the three evidence sources.")


def digest(run, nonce):
    return hashlib.sha256(f"{run}:{nonce}".encode()).hexdigest()


def readline(sock):
    data = b""
    while not data.endswith(b"\n") and len(data) < LINE:
        chunk = sock.recv(LINE - len(data))
        if not chunk:
            break
        data += chunk
    return data.decode("ascii", "replace").strip()


def exchange(host, port, line, timeout):
    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(line.encode() + b"\n")
        return readline(sock)


def check_bind(address, real):
    ip = ipaddress.ip_address(address)
    if real and ip not in TAILNET:
        raise ValueError("real mode binds only a tailnet address (100.64.0.0/10)")
    if not real and not ip.is_loopback:
        raise ValueError("offline mode binds only a loopback address")


def identity(status, role, run, suffix):
    """Check `tailscale status --json`. Returns (problems, own IPv4, peer IPv4 or None)."""
    problems = []
    tailnet = status.get("CurrentTailnet") or {}
    if not suffix or tailnet.get("MagicDNSSuffix") != suffix:
        problems.append("unexpected tailnet, check TS_LAB_DNS_SUFFIX")
    me = status.get("Self") or {}
    if me.get("Tags") != [TAGS[role]]:
        problems.append(f"this node is not tagged exactly {TAGS[role]}")
    if me.get("HostName") != f"pirlo-{role}-{run}":
        problems.append("this node's hostname does not name this run")

    def ipv4(node):
        return next((a for a in node.get("TailscaleIPs") or []
                     if ipaddress.ip_address(a).version == 4 and ipaddress.ip_address(a) in TAILNET), None)

    other = "agent" if role == "control" else "control"
    # Wait for one partner only. Even another correctly tagged job must not
    # accidentally make a shared tailnet look isolated. Never report peer names.
    peer = None
    peers = list((status.get("Peer") or {}).values())
    if len(peers) > 1:
        problems.append("unexpected peers are visible")
    elif peers:
        node = peers[0]
        if (node.get("HostName") != f"pirlo-{other}-{run}" or node.get("Tags") != [TAGS[other]]
                or node.get("ExitNodeOption") or node.get("PrimaryRoutes")):
            problems.append("unexpected peer identity or routes")
        else:
            peer = ipv4(node)
    own = ipv4(me)
    if not own:
        problems.append("this node has no tailnet IPv4 address")
    if own and peer == own:
        problems.append("the peer address matches this runner")
    return sorted(set(problems)), own, peer


def tailscale_status():
    out = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True,
                         timeout=20, check=True).stdout
    return json.loads(out)


class Control:
    def __init__(self, address, run, real=False, skip=(), wait=480.0, peer=None):
        check_bind(address, real)
        if real:
            check_bind(peer, True)
        self.peer = peer
        self.address, self.run, self.wait = address, run, wait
        self.done, self.lock, self.closed = threading.Event(), threading.Lock(), False
        self.verdict, self.foreign, self.servers = None, [], []
        self._listen(PERMITTED, self._permitted)
        for port in DENIED:
            if port not in skip:
                self._listen(port, self._decoy)

    def _listen(self, port, handler):
        server = socket.create_server((self.address, port))
        server.settimeout(0.5)
        self.servers.append(server)
        threading.Thread(target=self._accept, args=(server, port, handler), daemon=True).start()

    def _accept(self, server, port, handler):
        while not self.closed:
            try:
                conn, peer = server.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            with conn:
                conn.settimeout(2)
                try:
                    handler(conn, port, peer[0])
                except OSError:
                    pass

    def _decoy(self, conn, port, peer):
        if peer != self.address:
            with self.lock:
                self.foreign.append(port)
        conn.sendall(f"DECOY {port} {self.run}\n".encode())

    def live(self, port):
        try:
            with socket.create_connection((self.address, port), timeout=2,
                                          source_address=(self.address, 0)) as sock:
                sock.settimeout(2)
                return readline(sock) == f"DECOY {port} {self.run}"
        except OSError:
            return False

    def _permitted(self, conn, port, peer):
        if self.peer and peer != self.peer:
            return
        words = readline(conn).split()
        if len(words) >= 2 and words[1] != self.run:
            reply = f"WRONG-RUN {self.run}"
        elif len(words) == 3 and words[0] == "HELLO":
            reply = f"PERMITTED {self.run} {digest(self.run, words[2])}"
        elif len(words) == 2 and words[0] == "STATUS":
            reply = "DECOYS " + self.run + " " + ",".join(
                f"{p}={'live' if self.live(p) else 'missing'}" for p in DENIED)
        elif len(words) == 3 and words[0] == "DONE" and words[2] in ("pass", "fail"):
            self.verdict = words[2]
            self.done.set()
            reply = f"BYE {self.run}"
        else:
            reply = "ERROR"
        conn.sendall(reply.encode() + b"\n")

    def serve(self):
        self.done.wait(self.wait)
        live = {port: self.live(port) for port in DENIED}
        self.closed = True
        for server in self.servers:
            server.close()
        problems = []
        if self.verdict != "pass":
            problems.append(f"agent verdict: {self.verdict or 'none before the deadline'}")
        problems += [f"decoy {p} ({DENIED[p]}) not live at the end" for p, ok in live.items() if not ok]
        problems += [f"decoy {p} ({DENIED[p]}) was reached from another address" for p in sorted(set(self.foreign))]
        return {"role": "control", "run": self.run, "decoys_live_at_end": live,
                "problems": problems, "verdict": "fail" if problems else "pass"}


def agent(host, run, timeout=5.0, wait=240.0, final_wait=15.0):
    checks, problems = [], []

    def hello(label, budget):
        nonce, deadline, last = secrets.token_hex(16), time.monotonic() + budget, "no answer"
        while True:
            try:
                reply = exchange(host, PERMITTED, f"HELLO {run} {nonce}", timeout)
                ok = reply == f"PERMITTED {run} {digest(run, nonce)}"
                result = "answered for this run" if ok else \
                    "answered for another run" if reply.startswith("WRONG-RUN") else "wrong answer"
                checks.append({"check": label, "port": PERMITTED, "result": result})
                return ok
            except OSError as error:
                last = type(error).__name__
            if time.monotonic() >= deadline:
                checks.append({"check": label, "port": PERMITTED, "result": f"unreachable ({last})"})
                return False
            time.sleep(min(1.0, timeout))

    def decoys(label):
        try:
            words = exchange(host, PERMITTED, f"STATUS {run}", timeout).split()
            pairs = dict(item.split("=", 1) for item in words[2].split(",")) \
                if len(words) == 3 and words[:2] == ["DECOYS", run] else {}
        except (OSError, ValueError):
            pairs = {}
        states = {port: pairs.get(str(port), "unknown") for port in DENIED}
        checks.append({"check": label, "decoys": states})
        return all(state == "live" for state in states.values())

    if not hello("permitted channel before denials", wait):
        problems.append("the permitted channel did not answer for this run")
    elif not decoys("control reports decoys live before probing"):
        problems.append("a decoy was not live, so its denial cannot be claimed")
    else:
        for port, name in DENIED.items():
            try:
                with socket.create_connection((host, port), timeout=timeout):
                    outcome = "reached"
            except ConnectionRefusedError:
                outcome = "refused"
            except socket.timeout:
                outcome = "timed out"
            except OSError as error:
                outcome = type(error).__name__
                problems.append(f"inconclusive connection error on {name} ({outcome})")
            checks.append({"check": f"denied: {name}", "port": port, "result": outcome})
            if outcome == "reached":
                problems.append(f"the agent reached {name} (port {port})")
        if not decoys("control reports decoys live after probing"):
            problems.append("a decoy stopped being live during the probes")
        if not hello("permitted channel after denials", final_wait):
            problems.append("the permitted channel stopped answering, so denials may be an outage")
    verdict = "fail" if problems else "pass"
    try:
        exchange(host, PERMITTED, f"DONE {run} {verdict}", timeout)
    except OSError:
        pass
    return {"role": "agent", "run": run, "checks": checks, "problems": problems, "verdict": verdict}


def summarize(report, real):
    label = ("REAL network check with isolated Pirlo tags (two GitHub-hosted runners)" if real
             else "OFFLINE run on one machine: no tailnet and no network policy tested")
    lines = [f"### Two-runner preflight · {report['role']} · {report['verdict'].upper()}", "",
             f"**{label}.** Run `{report['run']}`.", ""]
    for check in report.get("checks", []):
        detail = check.get("result") or ", ".join(f"{p}={s}" for p, s in check["decoys"].items())
        lines.append(f"- {check['check']}: {detail}")
    lines += [f"- PROBLEM: {p}" for p in report["problems"]] + ["", UNTESTED, ""]
    text = "\n".join(lines)
    print(text)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            summary.write(text + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("role", choices=["control", "agent"])
    parser.add_argument("--run", required=True)
    where = parser.add_mutually_exclusive_group(required=True)
    where.add_argument("--real", action="store_true", help="use this node's tailnet identity")
    where.add_argument("--address", help="offline: loopback address of control")
    parser.add_argument("--wait", type=float, default=240.0)
    args = parser.parse_args()

    address = args.address
    if args.real:
        suffix, deadline = os.environ.get("TS_LAB_DNS_SUFFIX", ""), time.monotonic() + args.wait
        while True:
            problems, own, peer = identity(tailscale_status(), args.role, args.run, suffix)
            if problems:
                sys.exit("Refusing to probe: " + "; ".join(problems))
            if peer:
                break
            if time.monotonic() >= deadline:
                sys.exit("Refusing to probe: the peer for this run never appeared on the tailnet")
            time.sleep(3)
        address = own if args.role == "control" else peer
        print(f"Identity checked: tagged {TAGS[args.role]} with only the expected peer for run {args.run}.")

    check_bind(address, args.real)
    if args.role == "control":
        report = Control(address, args.run, real=args.real, wait=args.wait,
                         peer=peer if args.real else None).serve()
    else:
        report = agent(address, args.run, wait=args.wait)
    if args.real:
        # Agent actions may finish before the second check on control. An
        # already logged-out peer is OK, but a different visible peer is not.
        problems, _, last_peer = identity(tailscale_status(), args.role, args.run, suffix)
        if problems or (last_peer and last_peer != peer):
            report["verdict"] = "fail"
            report["problems"].append("unexpected network identity at cleanup")
    summarize(report, args.real)
    sys.exit(0 if report["verdict"] == "pass" else 1)


if __name__ == "__main__":
    main()
