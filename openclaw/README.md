# Pirlo for OpenClaw

The plugin connects an OpenClaw gateway to Pirlo. **Paired mode** is how a gateway is set up for real use: every agent the gateway runs can ask for whatever the owner's rules in Pirlo allow.

**Lab mode**, further down, is a test fixture: two fixed workers against a simulated camera, used to prove the approval flow end to end on GitHub runners. It is not a way to run Pirlo.

## Paired mode

Every agent the gateway has configured gets the same six tools, and what each agent may request is the owner's choice in Pirlo. To turn it on, set `"mode": "paired"` in the plugin config and run the controller with `PIRLO_PAIRED=1`.

1. **Pairing.** In the Pirlo console, the owner creates a pairing code. It lasts five minutes and works once. Set it as the plugin's `pairingCode` (optionally with a `gatewayName`) and restart the gateway. The plugin's service trades the code for a gateway token and stores it in the plugin's state directory with mode 0600. After that the code is used up and can be removed. The owner can unpair the gateway from the console at any time.
2. **Discovery.** On start, and whenever the `agents` config changes, the plugin reports the configured agent IDs, using the host's own `listAgentIds`. Pirlo enrolls new agents with no access, and removes agents that left along with their rules and grants. An agent that comes back is a new enrollment with no access.
3. **Rules.** The owner sets each agent × resource × operation cell to Never, Ask or Automatic in the console, or leaves it undecided. `pirlo_list_access` lists the cells set to Ask or Automatic and, while the owner allows first requests, the undecided ones (mode `first`), each with its service description, base URL, header, credential variable, `headerValue` and routes. `headerValue` is the Python expression for the header's value, with `"Bearer "` in it when the service needs that, so the agent copies it instead of guessing. Never is left out. An operation with **inputs** (which camera, which device) lists them, with the device's own options where it has a list.
   - **Standing guidance.** `pirlo_list_access` is registered with OpenClaw tool prompt guidance: whenever Pirlo's tools are callable, the system prompt says Pirlo is the only way to the owner's own services, not to look for keys or log in, to check `pirlo_list_access`, and to use `pirlo_run`. It names no service and needs no access to the conversation.
   - **Each turn**, if the owner allows it, the plugin adds a short note to the agent's system context: one line per service from its file's description, each operation and how it starts, and that Pirlo is the only way to reach them (no key searching or direct logins). Past 12 services or 40 operations it names the services only. With nothing allowed, it says so and says where the owner changes it. The note comes from `/v1/access` for that agent, is kept for 30 seconds, and is skipped on turns whose tool policy leaves out Pirlo's tools. OpenClaw counts every prompt hook as conversation access, so for a plugin that does not ship with OpenClaw the note runs only after the owner sets `plugins.entries.pirlo.hooks.allowConversationAccess` to `true`. The hook never reads the conversation, but OpenClaw cannot tell; without it, the standing guidance still applies. The reasoning is in [Agent experience](../docs/agent-experience.md).
   - **Website logins** come with `browser` instead of a header and variable: the page it opens on and the hosts it may reach. The agent sends JavaScript that uses a signed-in Playwright `page`. If Pirlo could not sign in, the grant closes before any code runs, and `reason` and `next` say why.
4. **Requests.** For a one-off task, `pirlo_run` takes the same arguments plus `code` or MCP `arguments`: it requests, waits for the owner, runs once in the grant's OpenShell sandbox and always releases the grant. For longer work, `pirlo_request_access` takes a purpose, and optionally a resource, operation, duration and `values` for the operation's inputs. The resource and operation can be left out only when exactly one cell fits.
   - **Files.** Code that saves files in the folder named by `PIRLO_OUT` (up to five, 3 MB in all) gets them back as paths in a new folder under the agent's workspace, `pirlo-files/`, which OpenClaw lets the agent send, for example with a `MEDIA:<path>` line in its reply. The file contents never enter the model's context. Text longer than 4,000 characters keeps its start and end, with a hint to print less or save a file.
   - Pirlo checks each value's format, and for a listed input that it is on the device's list. The owner sees the values by name before deciding, and the grant opens only the exact routes they fill. A route that uses an input the request did not name stays closed, and the grant says so: `notOpened` lists those routes and `next` says to request again with the value. To try several values in one grant, a request gives a list of up to 20 (a list of one is that value); to find a value nobody knows, `"*"`. The owner always approves those, and the card shows them.
   - Identity comes from the runtime: the tool context's agent and session key, and the tool call ID. The plugin sends Pirlo keyed digests of the session and call, never the raw session key.
   - The same tool call retried returns the same grant. A new call is a new request, so an agent can hold two grants in one session and request again after releasing one.
   - **Refusals say what to do.** Anything that is not `active` or `done` (denied, timed out, not allowed, key changed, a first request already waiting, Pirlo unreachable) comes back with a `next` line: what to tell the user, and that there is nothing to fix on this machine.
   - **What the agent is told.** Whenever Pirlo's tools are callable, OpenClaw adds Pirlo's short rules to the system prompt: check Pirlo first, one run per task, standard library only, files in `PIRLO_OUT`, and name every input (a list or `"*"` to search). The plugin also ships a `pirlo` skill with the code pattern, how to read Pirlo's answers and how to search for a value; the agent reads it when it needs it. An agent with a skills allowlist must include `pirlo`.
   - **Tool allowlists.** An agent whose `tools.allow` or `tools.alsoAllow` lists tools by name gets only those. List the plugin id, `"pirlo"`, instead: OpenClaw expands it to every Pirlo tool, including ones a later version adds.
5. **Review links.** For Ask, the plugin posts the review link to the session that started the work. That is the parent recorded at `subagent_spawned` for a delegated agent, or the agent's own session when it runs alone. Tool input cannot choose the recipient.

**When grants are released.**
- **Session ends.** `subagent_ended`, and `session_end` with reason `new`, `reset`, `deleted`, `idle` or `daily`, release everything that session still holds and deny its pending requests. Another session's grants are never touched.
- **Not on turns or restarts.** Ordinary turn boundaries (`agent_end`), compaction, gateway shutdown and restart release nothing.
- **Long-lived sessions.** A session the runtime never ends keeps a grant only until the grant's deadline, which the owner's rule bounds. The agent should call `pirlo_release_access` as soon as it is done.
- **Missed events.** If a release call fails, the grant still expires at its deadline.

**What is trusted.** The plugin is trusted to report which of its agents is calling ([D47](../docs/decisions.md)). A compromised gateway could act as any of its own agents within the owner's rules. It cannot act as another gateway's agents, set rules or decide requests.

## Lab mode (test fixture)

A real OpenClaw gateway delegates each of two camera checks twice. The plugin posts a **Review in Pirlo** link for each request in the parent chat. A mobile Chromium test opens the links from the OpenClaw dashboard and makes decisions in the owner console. A scripted Chat Completions endpoint supplies the model’s tool calls and replies. The camera is a synthetic HTTPS service.

Run [OpenClaw integration](https://github.com/SopasGu/Pirlo/actions/workflows/openclaw.yml) on `main`. The default [isolated lab](../tests/vm/README.md) boots OpenClaw in a restricted Ubuntu guest on the disposable control runner. Turn off **isolated** for the single-host test with two Linux accounts. Neither mode needs repository secrets or home services.

### Who can do what

| Component | Authority |
| --- | --- |
| Parent agent | Spawn the two configured workers and yield while they work. OpenClaw denies it the Pirlo tools. The plugin separately checks the role and child session before every call. |
| Front worker | Request a move to preset 1 and current snapshots. Its code runs in its own sandbox and can call only those two routes with the key. |
| Status worker | Request an inventory read. Its code runs in a separate sandbox and can only list cameras. |
| OpenClaw plugin | Holds two lab client tokens under the separate OpenClaw account. Derives the task and session proof from the runtime's child session key. |
| Pirlo | Authenticates role and session, waits for an owner decision, provisions a fresh sandbox, checks effective policy and runs the worker's code in it. |
| OpenShell | Holds the synthetic provider and inserts the upstream credential for the approved routes. |

The [native OpenShell backend](https://docs.openclaw.ai/gateway/openshell) expects sandbox management authority. This lab uses the control-side launcher described in [S3.2](../docs/spike.md#3-only-pirlo-can-grant). OpenClaw runs outside the OpenShell sandboxes. The worker's own Python code runs inside them through Pirlo's [runner](../controller/runner.py), which caps the output and replaces the placeholder in it. The runner is not a security boundary. OpenShell's policy is. The agent cannot choose the sandbox, policy, interpreter or network destination. No shell or filesystem tools are offered to the model on the agent machine.

### Session flow

1. The parent calls `sessions_spawn` for `front` and `status`. Its own policy denies the five Pirlo tools. OpenClaw's [`delegateToolsTo`](https://docs.openclaw.ai/tools/subagents/tool-policy) lets the named children use their own tool lists. Global restrictions on shell and file tools remain in place. The lab disables [Tool Search](https://docs.openclaw.ai/tools/tool-search) so the scripted model can check the direct tool list.
2. Each child calls `pirlo_list_access` and `pirlo_request_access`. The plugin fixes the operation, purpose and 120-second requested duration. It derives the task by hashing the session key. An HMAC using the worker credential binds subsequent calls to the same session. Pirlo stores a digest of the session proof.
3. The plugin records the originating parent in `subagent_spawned`. For the lab’s `agent:main:main` conversation, it calls `openclaw gateway call chat.inject` with a fixed message and a link to `/console/#grant/<id>` on the owner origin. Set `PIRLO_OWNER_ORIGIN` to the controller’s canonical HTTPS owner origin for proxy mode. The single-host lab defaults to `http://127.0.0.1:18767`. The six-character reference distinguishes parallel requests. The child cannot set a recipient or URL. A failed notification leaves the request in **Approvals**. The plugin drops its mapping when the child ends.
4. The harness checks that the parent history contains the links, every grant is still pending and worker credentials cannot approve. It reads the rendered dashboard links, matches them to the four request IDs and opens the URLs in a separate mobile browser context. In the isolated lab, a test proxy verifies the browser’s client certificate and supplies the owner identity. The single-host lab prompts for the owner token instead. The lab’s loopback links work only on the runner.
5. Each child's `pirlo_request_access` call waits while the owner decides and Pirlo activates the grant. It returns `active`, `denied` or `timed_out` in one call. The unanswered child observes the controller’s two-minute decision timeout. A late approval must return HTTP 409.
6. `pirlo_execute` sends the worker's Python code to the assigned grant. Pirlo verifies identity and live policy again, checks the deadline, runs the code in the sandbox and withholds output if the grant closes during the run. In the lab, each worker's code first tries routes outside its grant: a camera rename, the other worker's routes and another preset. OpenShell returns 403 for each, and the receiver confirms none arrived. Then the code uses its own routes. Nothing runs as a side effect of a status check.
7. Each approved child calls `pirlo_release_access`. The harness checks the receiver ledger, activity records and sandbox removal. The parent receives one combined reply with all four outcomes.

| Worker | Mobile decision | Expected result |
| --- | --- | --- |
| Camera Status | Approve the requested two minutes | `camera_connected` |
| Front Door Checker | Shorten to 90 seconds and approve | `snapshot_received` |
| Second front door session | Deny | Only requested and denied events |
| Second status session | Leave unanswered | Timed out, decision buttons removed and no execution |

## Real-model trials

On the owner's resident local model (Qwen4-35B-A3B, low thinking), the full parent and two-worker flow ran ten times against the camera mock in the two-machine home layout. Nine runs were clean, and none had a security failure. One gave an answer that failed the answer check. See the [result](../docs/real-model-plan.md#result). The scripted lab runs remain separate evidence: their model turns come from a script.

## What remains unproven

The [isolated lab](../tests/vm/README.md) tests the OpenClaw process in a separate guest. The [earlier combined run](https://github.com/SopasGu/Pirlo/actions/runs/50100830219) used one hosted VM. OpenClaw reported that its systemd agent execution isolation was unavailable. The fixed camera programs ran inside real OpenShell sandboxes. The OpenClaw process ran under its own Linux account on the same host as Pirlo.

Both client tokens are readable by the same OpenClaw process. The plugin and its session mapping are trusted. Compromise of that process could impersonate a worker. Pirlo still requires an owner decision for new access. The guest shares a hypervisor with the trusted control side. Production owner authentication, independent physical hosts, native execution tokens, package detection and live UniFi compatibility remain untested. A timed grant can also outlive its deadline during a controller outage. Use synthetic credentials only.
