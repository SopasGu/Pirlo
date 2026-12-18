#!/usr/bin/env python3
"""Two-runner lab helpers around the preflight's identity checks.

addresses  (control) wait for the agent runner of this run, verify both identities and
           write the two tailnet addresses to private files. Nothing is printed.
hold       (agent) keep the agent runner up until control marks the lab finished, or
           stop when control leaves the tailnet.
"""
import argparse
import os
import sys
import time
from pathlib import Path

import probe


def addresses(run, out, wait, status=probe.tailscale_status):
    suffix, deadline = os.environ.get("TS_LAB_DNS_SUFFIX", ""), time.monotonic() + wait
    while True:
        problems, own, peer = probe.identity(status(), "control", run, suffix)
        if problems:
            sys.exit("Refusing to start the lab: " + "; ".join(problems))
        if peer:
            break
        if time.monotonic() >= deadline:
            sys.exit("Refusing to start the lab: the agent runner for this run is not on the tailnet")
        time.sleep(3)
    for name, value in (("control", own), ("agent", peer)):
        path = Path(out) / name
        path.touch(0o600)
        path.write_text(value)
    print(f"Identity checked: control and agent runners for run {run} only.")


def hold(run, marker, wait, status=probe.tailscale_status, pause=5.0):
    suffix, deadline, missing = os.environ.get("TS_LAB_DNS_SUFFIX", ""), time.monotonic() + wait, 0
    while time.monotonic() < deadline:
        if Path(marker).exists():
            print("Control marked the lab finished.")
            return
        current = status()
        problems, _, peer = probe.identity(current, "agent", run, suffix)
        if problems:
            sys.exit("Stopping: " + "; ".join(problems))
        online = peer and any(n.get("Online") for n in (current.get("Peer") or {}).values())
        missing = 0 if online else missing + 1
        if missing >= 6:
            sys.exit("Control left the tailnet before finishing the lab")
        time.sleep(pause)
    sys.exit("Timed out waiting for control to finish the lab")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("action", choices=["addresses", "hold"])
    parser.add_argument("--run", required=True)
    parser.add_argument("--out", help="addresses: private directory for the two addresses")
    parser.add_argument("--marker", default="/tmp/pirlo-lab-done")
    parser.add_argument("--wait", type=float, default=240.0)
    args = parser.parse_args()
    if args.action == "addresses":
        addresses(args.run, args.out, args.wait)
    else:
        hold(args.run, args.marker, args.wait)


if __name__ == "__main__":
    main()
