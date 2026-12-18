# Two-runner lab (Stage 5)

This preflight checks the network between two GitHub-hosted runners before the full Stage 5 lab is built on them. One runner plays `pirlo-control` and the other plays `pirlo-agent`. It tests reachability only. It uses temporary network identities and synthetic probes. Pirlo, OpenShell, OpenClaw and camera credentials stay out of this test.

| Run | What it shows | What it does not show |
| --- | --- | --- |
| **Offline self-test** (every relevant push; manual runs by default) | `probe.py` passes the good case and fails each bad one: a fake peer, a control from another run, lost connectivity, a missing decoy, a policy that lets the agent through, the wrong tailnet, an untagged device, a node holding both tags, and a public or non-tailnet bind. A local forwarder stands in for the tailnet policy. | Anything about Tailscale, the policy file or two separate machines. |
| **Real check** (manual, from `main`, with confirmation) | On the lab tailnet, the agent reaches control on TCP 18767 for this run. Live decoys on 17670 (OpenShell management), 18766 (mock Protect) and 18768 (owner proxy) are unreachable from the agent. 18767 still answers afterwards, so an outage can't pass as a denial. Control checks that no decoy was reached from another address. | The hardware gate. The agent's inability to approve, attach or export credentials, both workers' operations, revocation, recovery and evidence agreement are all tested later, on the full lab. It also doesn't prove the tailnet policy isolates the lab tags; the owner's review below does that. |

[GitHub Actions run 50159943449](https://github.com/SopasGu/Pirlo/actions/runs/50159943449) passed 20 offline cases. Both live jobs were skipped. No tailnet policy or live connectivity was tested.

Probes carry only the run ID, random nonces and port numbers. Listeners bind only control's tailnet address, never `0.0.0.0`. Reports contain no IP addresses.

## Full lab across both runners

With **full** enabled, the [OpenClaw lab](../openclaw/README.md) runs after a passing preflight. The agent runner takes the place of the [nested VM guest](../vm/README.md):

| Component | Runner | Access |
| --- | --- | --- |
| Pirlo, SQLite, OpenShell gateway, worker sandboxes, camera mock, identity proxy, owner browser | Control | Pirlo's worker API also listens on control's tailnet address, TCP 18767. Nothing else is bound for the agent. |
| OpenClaw 2026.12.14 and the Pirlo plugin | Agent, as the unprivileged `claw` account | Two worker tokens and the worker API over the tailnet. No owner credential, no gateway management credential, no camera key. |

[lab.sh](lab.sh) verifies both identities again and reaches the agent over Tailscale SSH as `claw` only. It checks that the runners have different boot IDs, that `claw` has no sudo, and that the agent's plugin files match control's. SSH then carries two loopback forwards: the OpenClaw dashboard to control's browser, and the scripted fixture model to the agent. The worker API is **not** forwarded. The agent-side [check](../vm/check.py) confirms that the worker API answers over the tailnet and that SSH, the OpenShell gateway, the mock and the owner proxy on control do not. Every run of the OpenClaw lab's own checks follows: approval, shortening, denial and expiry from the owner's phone view; sandbox execution and OpenShell's 403s; the camera receiver ledger; release and sandbox removal. The agent runner holds the tailnet until control finishes, and stops if control leaves.

Both tailnet addresses are masked in GitHub logs. Model turns are scripted. Synthetic data only.

### Results

| GitHub Actions run | Result |
| --- | --- |
| [50186880609](https://github.com/SopasGu/Pirlo/actions/runs/50186880609), preflight only | Pass. Each runner held only its own tag and saw only its partner. The agent reached 18767. The three live decoys timed out, and 18767 still answered afterwards. |
| [50190281369](https://github.com/SopasGu/Pirlo/actions/runs/50190281369), full | Fail before the lab. The preflight passed and Tailscale SSH reached `claw`, then one combined identity check failed without naming itself. The checks now report separately. The cause was not identified; the machine-ID guess was wrong, because the next run's IDs differed. |
| [50191001752](https://github.com/SopasGu/Pirlo/actions/runs/50191001752), full | **Pass**, in under five minutes per job. |

In run 50191001752:
- **Separate machines:** distinct boot IDs and machine IDs. `claw` had no root and no sudo, and the plugin files matched.
- **Network:** the agent reached Pirlo's worker API over the tailnet only. SSH, the OpenShell gateway, the mock and the owner proxy on control did not answer.
- **Owner identity:** the owner view refused a missing, forged or wrong identity, a foreign host and cross-origin reads.
- **The lab's own checks all passed:**
  - four pending requests, each linked once;
  - the owner's direct link, without a token;
  - default approval, shortened approval, denial, expiry, and rejection of a late approval;
  - each worker's own code denied outside its grant and succeeding inside it;
  - one combined parent reply;
  - the receiver ledger matched the assigned routes;
  - both grants released and both sandboxes removed.

**Not covered by this run (still open for the hardware gate):**
- owner revocation of an active grant;
- outage, restart and failed cleanup across machines;
- a deliberate attempt by agent-side code to approve, attach or export a credential;
- agreement of the three evidence sources on these runners.

Model turns were scripted.

## Setup (owner only, once)

The lab needs two tags, `tag:pirlo-control` and `tag:pirlo-agent`. For the preflight, exactly one rule may involve them: agent to control on TCP 18767. The full lab adds only control-to-agent SSH as `claw` (below). Nothing else may reach them, and they may reach nothing else. There are two ways to get that.

- **Option A, an existing tailnet** (no new account). Add the lab tags to the policy you already have, and prove through the review below that nothing else touches them. Keep your current rules exactly as they are: replace nothing and relax nothing.
- **Option B, a dedicated lab tailnet.** Create a separate tailnet under another login, never add personal devices to it, and use the policy in step 1b as the whole file.

### 1a. Review the existing policy before adding the lab tags

**Why a review is needed.** Tailscale policies only allow; there is no deny rule. Every rule that matches a lab tag adds access, and adding the lab rule cannot take any of it away. So isolation holds only if **no existing rule, as `src` or `dst`, matches the lab tags or their addresses**. Adding the rule below doesn't establish that. The owner's review does.

**Merge only these entries** into the existing sections. Keep every other entry and don't reorder anything.

```jsonc
// tagOwners: add
"tag:pirlo-control": ["autogroup:admin"],
"tag:pirlo-agent": ["autogroup:admin"],

// grants: add (with an "acls" policy, the equivalent is
// {"action": "accept", "proto": "tcp", "src": ["tag:pirlo-agent"], "dst": ["tag:pirlo-control:18767"]})
{"src": ["tag:pirlo-agent"], "dst": ["tag:pirlo-control"], "ip": ["tcp:18767"]},

// tests: add. Saving the policy fails if any of these do not hold.
{
  "src": "tag:pirlo-agent",
  "accept": ["tag:pirlo-control:18767"],
  "deny": ["tag:pirlo-control:17670", "tag:pirlo-control:18766", "tag:pirlo-control:18768",
           "tag:pirlo-control:22", "tag:pirlo-agent:18767"]
},
{"src": "tag:pirlo-control", "deny": ["tag:pirlo-agent:18767", "tag:pirlo-agent:22"]}
```

**Before saving, add tests for your own devices, but only in the live policy, never in this repository.** For each of your users or groups, add a test with that source that denies `tag:pirlo-control:18767` and `tag:pirlo-agent:22`. For a few of your important devices or tags, add their ports to the `deny` lists of the two lab tests above. Policy tests check only the ports you name, so they back up the review and don't replace it.

**Owner checklist.** Read every section of the live policy. The answer to each question must be "no".

- [ ] Does any rule use `*` as a source or destination, including the default allow-all rule? `*` matches tagged devices. A tailnet that still has the default allow-all rule can't host the lab without first replacing that rule, which this option rules out; use option B.
- [ ] Does any source or destination use an IP range or host alias that covers `100.64.0.0/10` or the tailnet's IPv6 range? Those match the runners' addresses.
- [ ] Does any rule name `tag:pirlo-control` or `tag:pirlo-agent`, apart from the one rule and the tests above?
- [ ] Does any rule allow the lab tags to reach `autogroup:internet` (exit nodes) or a subnet route?
- [ ] Does any `ssh` rule cover the lab tags, or `*`?
- [ ] Do `autoApprovers` name the lab tags for routes or exit nodes?
- [ ] Do `nodeAttrs` target `*` or the lab tags with an attribute that adds reachability, such as Funnel?
- [ ] Is Tailnet Lock on? If so, the runners need signed keys, and this setup doesn't cover that. Stop here.

Check both ACLs and grants. Review `autogroup:tagged` wherever supported and any rule targeting these tags through a selector or alias. Consult [Tailscale’s selector reference](https://tailscale.com/docs/reference/targets-and-selectors) and [grant evaluation rules](https://tailscale.com/docs/features/access-control/grants/grants-explained).

After saving, check the admin console's rule preview for each lab tag. It should show exactly the one 18767 rule.

**Second check during runs.** Each runner waits for exactly one visible peer with the expected run name and role. An extra peer, a stale run, an exit node or an advertised primary subnet route stops the check. The runners also decline subnet routes and DNS configuration. That catches some mistakes in the live run. It can't prove isolation: visibility doesn't show every allowed port, and it says nothing about what your devices could reach on the runners. The owner's review is the primary control.

### 1b. Dedicated lab tailnet: whole policy

Replace the new tailnet's default allow-all policy with this file. It has one rule and nothing else: no SSH, no other ports, no access for users' devices. That is enough for the preflight.

```json
{
  "tagOwners": {
    "tag:pirlo-control": ["autogroup:admin"],
    "tag:pirlo-agent": ["autogroup:admin"]
  },
  "grants": [
    {"src": ["tag:pirlo-agent"], "dst": ["tag:pirlo-control"], "ip": ["tcp:18767"]}
  ],
  "ssh": [],
  "tests": [
    {"src": "tag:pirlo-agent", "accept": ["tag:pirlo-control:18767"],
     "deny": ["tag:pirlo-control:17670", "tag:pirlo-control:18766", "tag:pirlo-control:18768"]}
  ]
}
```

**For the full lab**, use this file instead. It adds one rule in the other direction: control may open SSH to the agent, and Tailscale SSH accepts it only as `claw`. The agent still reaches control on TCP 18767 only. Control is the trusted side, so it may reach in. The agent may never reach out.

```json
{
  "tagOwners": {
    "tag:pirlo-control": ["autogroup:admin"],
    "tag:pirlo-agent": ["autogroup:admin"]
  },
  "grants": [
    {"src": ["tag:pirlo-agent"], "dst": ["tag:pirlo-control"], "ip": ["tcp:18767"]},
    {"src": ["tag:pirlo-control"], "dst": ["tag:pirlo-agent"], "ip": ["tcp:22"]}
  ],
  "ssh": [
    {"action": "accept", "src": ["tag:pirlo-control"], "dst": ["tag:pirlo-agent"], "users": ["claw"]}
  ],
  "tests": [
    {"src": "tag:pirlo-agent", "accept": ["tag:pirlo-control:18767"],
     "deny": ["tag:pirlo-control:22", "tag:pirlo-control:17670", "tag:pirlo-control:18766", "tag:pirlo-control:18768"]},
    {"src": "tag:pirlo-control", "accept": ["tag:pirlo-agent:22"],
     "deny": ["tag:pirlo-agent:18789", "tag:pirlo-agent:18890", "tag:pirlo-agent:18767"]}
  ],
  "sshTests": [
    {"src": "tag:pirlo-control", "dst": ["tag:pirlo-agent"], "accept": ["claw"], "deny": ["root", "runner"]},
    {"src": "tag:pirlo-agent", "dst": ["tag:pirlo-control"], "deny": ["claw", "root", "runner"]}
  ]
}
```

The full lab runs only on a dedicated tailnet (option B). On an existing tailnet, an `ssh` rule for the lab tags would need its own review.

### 2. One identity per role

Create two [workload identity federation](https://tailscale.com/docs/features/workload-identity-federation) trust credentials for GitHub Actions. Each needs the writable `auth_keys` scope and exactly one tag:

| Trust credential | Tag | Subject |
| --- | --- | --- |
| control | `tag:pirlo-control` | `repo:SopasGu@262275194/Pirlo@1500180674:environment:pirlo-control` |
| agent | `tag:pirlo-agent` | `repo:SopasGu@262275194/Pirlo@1500180674:environment:pirlo-agent` |

Use the GitHub issuer `https://token.actions.githubusercontent.com` and the generated audience for each identity. Require the exact subject for that role and the custom claims `ref=refs/heads/main`, `event_name=workflow_dispatch` and `workflow_ref=SopasGu/Pirlo/.github/workflows/two-runner.yml@refs/heads/main`. This repository uses immutable OIDC subjects; verify the prefix with `gh api repos/SopasGu/Pirlo/actions/oidc/customization/sub --jq .sub_claim_prefix` before configuring trust. Each job can join under its own tag only. Separate trust credentials prevent either role from assigning the other role’s tag.

### 3. GitHub environments

Create the environments `pirlo-control` and `pirlo-agent`. Restrict each one's deployment branches to `main`. Store each role’s `TS_CLIENT_ID` and `TS_AUDIENCE` as environment secrets so GitHub masks the identifiers in logs. Workload identity federation avoids storing a long-lived access key.

### 4. Tailnet check

Store the exact MagicDNS suffix as the repository secret `TS_LAB_DNS_SUFFIX`. This masks the value in GitHub logs. The jobs check that all three settings exist before connecting, then verify the network and peer identity before opening listeners or probing any port. Only the owner should configure trust. Do not post identifiers or the policy in an issue.

### What stays out of this repository

The live policy, your device names, users, groups and addresses, the tailnet suffix and the trust credential IDs. The repository holds only the lab tags, the one lab rule and the lab tests shown above.

## Running

- **Offline:** push a change under `tests/two_runner/`, or run **Two-runner network preflight** without the network box. No permissions beyond reading the repository.
- **Real:** run it from `main` with **network** checked and **confirm** set to `verified isolated Pirlo tags`, which affirms that the owner review in step 1a (or the dedicated policy in 1b) is in place. Anything else fails in the `refuse` job before any runner joins. Both nodes are ephemeral, are named with the run ID, and log out when their jobs end.
