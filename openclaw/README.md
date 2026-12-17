# Pirlo for OpenClaw

A real OpenClaw gateway delegates each of two camera checks twice. The plugin posts a **Review in Pirlo** link for each request in the parent chat. A mobile Chromium test opens the links from the OpenClaw dashboard and makes decisions in the owner console. By default a Chat Completions fixture scripts tool selection and replies. The [optional CPU model](../tests/openclaw/README.md) can generate the approved front worker’s five Python calls and choose tools and reports for both front sessions. In the hybrid modes Qwen gets the actual OpenClaw tool schemas for discovery, requesting access and release. The release call must copy the exact grant ID from the task. A separate constrained turn generates the Python, and the fixture supplies the execution grant ID. The camera is a synthetic HTTPS service.

Run [OpenClaw integration](https://github.com/SopasGu/Pirlo/actions/workflows/openclaw.yml) on the branch under test. The default [isolated lab](../tests/vm/README.md) boots OpenClaw in a restricted Ubuntu guest on the disposable control runner. Turn off **isolated** for the single-host test with two Linux accounts. Neither mode needs repository secrets or home services.

## Who can do what

| Component | Authority |
| --- | --- |
| Parent agent | Spawn the two configured workers and yield while they work. OpenClaw denies it the Pirlo tools. The plugin separately checks the role and child session before every call. |
| Front worker | Request a move to preset 1 and current snapshots. Its code runs in its own sandbox and can call only those two routes with the key. |
| Status worker | Request an inventory read. Its code runs in a separate sandbox and can only list cameras. |
| OpenClaw plugin | Holds two lab client tokens under the separate OpenClaw account. Derives the task and session proof from the runtime's child session key. |
| Pirlo | Authenticates role and session, waits for an owner decision, provisions a fresh sandbox, checks effective policy and runs the worker's code in it. |
| OpenShell | Holds the synthetic provider and inserts the upstream credential for the approved routes. |

The [native OpenShell backend](https://docs.openclaw.ai/gateway/openshell) expects sandbox management authority. This lab uses the control-side launcher described in [S3.2](../docs/spike.md#3-only-pirlo-can-grant). OpenClaw runs outside the OpenShell sandboxes. The worker's own Python code runs inside them through Pirlo's [runner](../controller/runner.py), which caps the output and replaces the placeholder in it. The runner is not a security boundary. OpenShell's policy is. The agent cannot choose the sandbox, policy, interpreter or network destination. No shell or filesystem tools are offered to the model on the agent machine.

## Session flow

1. The parent calls `sessions_spawn` for `front` and `status`. Its own policy denies the five Pirlo tools. OpenClaw's [`delegateToolsTo`](https://docs.openclaw.ai/tools/subagents/tool-policy) lets the named children use their own tool lists. Global restrictions on shell and file tools remain in place. The lab disables [Tool Search](https://docs.openclaw.ai/tools/tool-search) so the fixture can check the direct tool list.
2. Each child calls `pirlo_list_access` and `pirlo_request_access`. The plugin fixes the operation, purpose and 120-second requested duration. It derives the task by hashing the session key. An HMAC using the worker credential binds subsequent calls to the same session. Pirlo stores a digest of the session proof.
3. The plugin records the originating parent in `subagent_spawned`. For the lab’s `agent:main:main` conversation, it calls `openclaw gateway call chat.inject` with a fixed message and a link to `/console/#grant/<id>` on the owner origin. Set `PIRLO_OWNER_ORIGIN` to the controller’s canonical HTTPS owner origin for proxy mode. The single-host lab defaults to `http://127.0.0.1:18767`. The six-character reference distinguishes parallel requests. The child cannot set a recipient or URL. A failed notification leaves the request in **Approvals**. The plugin drops its mapping when the child ends.
4. The harness checks that the parent history contains the links, every grant is still pending and worker credentials cannot approve. It reads the rendered dashboard links, matches them to the four request IDs and opens the URLs in a separate mobile browser context. In the isolated lab, a test proxy verifies the browser’s client certificate and supplies the owner identity. The single-host lab prompts for the owner token instead. The lab’s loopback links work only on the runner.
5. Each child's `pirlo_request_access` call waits while the owner decides and Pirlo activates the grant. It returns `active`, `denied` or `timed_out` in one call. The unanswered child observes the controller’s two-minute decision timeout. A late approval must return HTTP 409.
6. `pirlo_execute` sends the worker's Python code to the assigned grant. Pirlo verifies identity and live policy again, checks the deadline, runs the code in the sandbox and withholds output if the grant closes during the run. Both workers try routes inside and outside their grants. OpenShell returns 403 for attempts such as renaming the camera, moving to a different preset or calling the other worker’s routes. The receiver checks that none of those requests arrived. Nothing runs as a side effect of a status check.
7. Each approved child calls `pirlo_release_access`. The harness checks the receiver ledger, activity records and sandbox removal. The parent receives one combined reply with all four outcomes.

| Worker | Mobile decision | Expected result |
| --- | --- | --- |
| Camera Status | Approve the requested two minutes | `camera_connected` |
| Front Door Checker | Shorten to 90 seconds and approve | `snapshot_received` |
| Second front door session | Deny | Only requested and denied events |
| Second status session | Leave unanswered | Timed out, decision buttons removed and no execution |

With `choices=front-timeout` or `choices=hybrid-timeout`, the second front session expires and the second status session receives an explicit denial. Both must stop without execution.

## What remains unproven

The [isolated lab](../tests/vm/README.md) tests the OpenClaw process in a separate guest. The [earlier combined run](https://github.com/SopasGu/Pirlo/actions/runs/50100830219) used one hosted VM. OpenClaw reported that its systemd agent execution isolation was unavailable. The fixed camera programs ran inside real OpenShell sandboxes. The OpenClaw process ran under its own Linux account on the same host as Pirlo.

Both client tokens are readable by the same OpenClaw process. The plugin and its session mapping are trusted. Compromise of that process could impersonate a worker. Pirlo still requires an owner decision for new access. The guest shares a hypervisor with the trusted control side. Production owner authentication, independent physical hosts, native execution tokens, real-model reliability, package detection and live UniFi compatibility remain untested. A timed grant can also outlive its deadline during a controller outage. Use synthetic credentials only.
