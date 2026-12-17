# Two-runner network preflight (Stage 5)

This preflight checks the network between two GitHub-hosted runners before the full Stage 5 lab is built on them. One runner plays `pirlo-control` and the other plays `pirlo-agent`. It tests reachability only. It uses temporary network identities and synthetic probes. Pirlo, OpenShell, OpenClaw and camera credentials stay out of this test.

| Run | What it shows | What it does not show |
| --- | --- | --- |
| **Offline self-test** (every relevant push; manual runs by default) | `probe.py` passes the good case and fails each bad one: a fake peer, a control from another run, lost connectivity, a missing decoy, a policy that lets the agent through, the wrong tailnet, an untagged device, a node holding both tags, and a public or non-tailnet bind. A local forwarder stands in for the tailnet policy. | Anything about Tailscale, the policy file or two separate machines. |
| **Real check** (manual, from `main`, with confirmation) | On a throwaway tailnet, the agent reaches control on TCP 18767 for this run. Live decoys on 17670 (OpenShell management), 18766 (mock Protect) and 18768 (owner proxy) are unreachable from the agent. 18767 still answers afterwards, so an outage can't pass as a denial. Control checks that no decoy was reached from another address. | The hardware gate. The agent's inability to approve, attach or export credentials, both workers' operations, revocation, recovery and evidence agreement are all tested later, on the full lab. |

Probes carry only the run ID, random nonces and port numbers. Listeners bind only control's tailnet address, never `0.0.0.0`. Reports contain no IP addresses.

## Setup (owner only, once)

Use a **separate, throwaway tailnet** created under a different login. Never use the home tailnet, and never add personal devices to this one. Both scripts refuse to run if they see a node without lab tags.

1. **Policy.** Replace the new tailnet's default allow-all policy with this deny-by-default file. It has one rule, agent to control on TCP 18767, and nothing else: no SSH, no other ports, no access for users' devices.

   ```json
   {
     "tagOwners": {
       "tag:pirlo-control": ["autogroup:admin"],
       "tag:pirlo-agent": ["autogroup:admin"]
     },
     "grants": [
       {"src": ["tag:pirlo-agent"], "dst": ["tag:pirlo-control"], "ip": ["tcp:18767"]}
     ],
     "ssh": []
   }
   ```

2. **One identity per role.** Create two [workload identity federation](https://tailscale.com/docs/features/workload-identity-federation) trust credentials for GitHub Actions. Each needs the writable `auth_keys` scope and exactly one tag:

   | Trust credential | Tag | Subject |
   | --- | --- | --- |
   | control | `tag:pirlo-control` | `repo:SopasGu@262275194/Pirlo@1500180674:environment:pirlo-control` |
   | agent | `tag:pirlo-agent` | `repo:SopasGu@262275194/Pirlo@1500180674:environment:pirlo-agent` |

   Use the GitHub issuer `https://token.actions.githubusercontent.com` and the generated audience for each identity. Require the exact subject for that role and the custom claims `ref=refs/heads/main`, `event_name=workflow_dispatch` and `workflow_ref=SopasGu/Pirlo/.github/workflows/two-runner.yml@refs/heads/main`. This repository uses immutable OIDC subjects. Verify the prefix with `gh api repos/SopasGu/Pirlo/actions/oidc/customization/sub --jq .sub_claim_prefix` before configuring trust. Each job can join under its own tag only.

3. **GitHub environments.** Create the environments `pirlo-control` and `pirlo-agent`. Restrict each one's deployment branches to `main`. In each, set the variables `TS_CLIENT_ID` and `TS_AUDIENCE` from that role's trust credential. These are identifiers, not secrets, and there is no long-lived secret anywhere.

4. **Tailnet check.** Set the repository variable `TS_LAB_DNS_SUFFIX` to the throwaway tailnet's MagicDNS suffix. A run on any other tailnet stops before probing.

## Running

- **Offline:** push a change under `tests/two_runner/`, or run **Two-runner network preflight** without the network box. No permissions beyond reading the repository.
- **Real:** run it from `main` with **network** checked and **confirm** set to `join the throwaway test tailnet`. Anything else fails in the `refuse` job before any runner joins. Both nodes are ephemeral, are named with the run ID, and log out when their jobs end.
