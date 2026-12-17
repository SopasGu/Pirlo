# Pirlo for OpenClaw

The lab asks a real OpenClaw gateway to delegate two camera checks and repeat one request in a different session. A scripted Chat Completions endpoint supplies the model's tool calls and replies. OpenClaw owns the sessions, tool dispatch and completion delivery. An independent test owner reviews requests through Pirlo's HTTP API. The upstream is a synthetic HTTPS service.

Run [OpenClaw integration](https://github.com/SopasGu/Pirlo/actions/workflows/openclaw.yml) on `main`. The job uses one disposable Ubuntu runner with two Linux accounts. It requires no repository secrets or home services.

## Who can do what

| Component | Authority |
| --- | --- |
| Parent agent | Spawn the two configured workers and yield while they work. OpenClaw denies it the Pirlo tools. The plugin separately checks the role and child session before every call. |
| Front worker | Request a move to preset 1 and a current snapshot. The launcher returns `snapshot_received` when it receives a PNG. |
| Status worker | Request an inventory read. The launcher checks the simulated device and returns `camera_connected`. |
| OpenClaw plugin | Holds two lab client tokens under the separate OpenClaw account. Derives the task and session proof from the runtime's child session key. |
| Pirlo | Authenticates role and session, waits for an owner decision, provisions a fresh sandbox, checks effective policy and dispatches a fixed program. |
| OpenShell | Holds the synthetic provider and inserts the upstream credential for the approved routes. |

The [native OpenShell backend](https://docs.openclaw.ai/gateway/openshell) expects sandbox management authority. This lab uses the control-side launcher described in [S3.2](../docs/spike.md#3-only-pirlo-can-grant). OpenClaw runs outside the OpenShell sandboxes. Only the fixed [camera program](../controller/camera.py) runs inside them. The agent cannot provide a command, URL, path, policy or sandbox name. No shell or filesystem tools are offered to the model.

## Session flow

1. The parent calls `sessions_spawn` for `front` and `status`. Its own policy denies the five Pirlo tools. OpenClaw's [`delegateToolsTo`](https://docs.openclaw.ai/tools/subagents/tool-policy) lets the named children use their own tool lists. Global restrictions on shell and file tools remain in place. The lab disables [Tool Search](https://docs.openclaw.ai/tools/tool-search) so the scripted model can check the direct tool list.
2. Each child calls `pirlo_list_access` and `pirlo_request_access`. The plugin fixes the operation, purpose and 120-second requested duration. It derives the task by hashing the session key. An HMAC using the worker credential binds subsequent calls to the same session. Pirlo stores a digest of the session proof.
3. The owner harness checks all three requests and tests unauthorized calls. It denies one front-door request and approves the other two for 90 seconds each. Each child calls `pirlo_access_status`, which polls for up to 90 seconds. A still-pending result can be polled again.
4. The explicit `pirlo_execute` tool submits an empty body to the assigned grant. Pirlo verifies identity and live policy again, checks the deadline before dispatch and withholds results if the grant closes during execution. No operation runs as a side effect of a status check.
5. Each approved child calls `pirlo_release_access`. The harness checks the receiver ledger, activity records and sandbox removal. The parent receives both results and the denial through OpenClaw's completion mechanism.

## What remains unproven

Both client tokens are readable by the same OpenClaw process. The plugin and its session mapping are trusted. Compromise of that process could impersonate a worker. Pirlo still requires an owner decision for new access. These tests do not establish two-machine isolation, a secure owner UI, native execution tokens, real-model reliability, package detection or live UniFi compatibility. A timed grant can also outlive its deadline during a controller outage. Use synthetic credentials only.
