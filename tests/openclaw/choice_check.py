"""Standalone model check. No OpenClaw, tool dispatch, grants or camera."""
import sys

import code_turn
import worker_choice

# Same set of possible choices on every observation. Only this test sees the answers.
EXPECTED = {
    "start": "pirlo_list_access",
    "listed": "pirlo_request_access",
    "active": "pirlo_execute",
    "denied": "denied",
    "timed_out": "timed_out",
    "executed": "pirlo_release_access",
    "released": "snapshot_received",
}


def main():
    good = 0
    for observation, expected in EXPECTED.items():
        try:
            turn = worker_choice.choose(observation)
        except code_turn.Inconclusive as error:
            print(f"INCONCLUSIVE: {observation} {error}", flush=True)
            continue
        choice = turn["choice"]
        match = choice == expected
        good += int(match)
        print(f"Choice check: {observation} selected={choice} correct={match} "
              f"elapsed_s={turn['elapsed_s']:.2f}", flush=True)
    print(f"Choice check: {good}/{len(EXPECTED)} synthetic observations matched. No tools ran.")
    return int(good != len(EXPECTED))


if __name__ == "__main__":
    sys.exit(main())
