# Design decisions

This log records the proposed design from the 2026-12-16 review. Decisions marked **Spike** depend on the named checks in [spike.md](spike.md).

Private infrastructure details such as hostnames, addresses, and camera identifiers are deliberately left out. They belong in local configuration.

## Goal and scope

**D1. Pirlo is a general credential broker built on OpenShell. OpenClaw is its first client.**
Any agent runtime can be a client. The contest entry focuses on OpenClaw.
*Why:* Owners can delegate account access across runtimes while keeping the underlying credentials under their control.

**D2. The first release is a contest entry for the DEV OpenClaw Challenge (Round 2), submitted solo by Dec 23, 2026, 11:59 PM PT.**
The entry targets the DGX Spark North Pole Security Award. DEV requires a main track selection. We chose *A Clawmas Miracle* for that field and base our design decisions on the [North Pole Security criteria](https://dev.to/challenges/openclaw-2026-12-16).
*Why:* The award is judged on meaningful use of OpenShell, creative security implementations and practical usefulness. The practical example is a home assistant whose two helpers share one camera key. One may move the camera to its front-door preset and take snapshots. The other may only read camera status. OpenShell enforces each grant against code the agent wrote. The lab uses a simulated camera, and the OpenClaw plugin supports only these two camera roles.

**D3. Scope is not trimmed for time.** Real technical risk is called out instead.

**D4. The first milestone builds the full grant lifecycle.**
That includes requested, approved, active, closing, closed, and cleanup-unconfirmed states, a same-process retry after revocation, startup reconciliation, and an append-only audit log. Hard deadlines during outages, standing rules, and multiple owners remain future work.
*Why:* The README's revocation story is the heart of the security claim, so it must be real. The rest can be stated honestly as roadmap.

**D5. The demonstration uses a fresh OpenClaw instance, not any existing setup.**
*Why:* It is a proof of concept. A clean instance with one orchestrator and two workers keeps the trust story simple and reproducible.

## Architecture

**D6. Staged hardware testing runs on two LXD virtual machines on one host after remote acceptance.**
`pirlo-agent` runs OpenClaw and the Pirlo plugin. `pirlo-control` runs the Pirlo controller and console, an OpenShell gateway with Docker sandboxes, and the credential store.
*Why:* Separate machines let us verify which services the client can reach. First prove the layout remotely with synthetic data using the [build plan](build-plan.md). Qualify the local VMs separately before connecting hardware.

**D7. Use the latest OpenShell and OpenClaw releases, pinned at the start of the spike.**
*Why:* The execution handoff, provider bindings, and visibility of the final policy are version-sensitive. **Spike:** record a working combination in S0.2 and test the restricted execution path in S3 before choosing the backend.

**D8. Pirlo is a TypeScript monorepo.**
It holds the OpenClaw plugin, a Node controller, the console, and a `pirlo` command-line client. Grants and the audit log live in SQLite.
*Why:* The plugin must be TypeScript anyway. One language means shared types for requests, grant states, and audit events.

**D9. A service is an OpenShell provider profile plus a Pirlo operations file, both YAML, neither containing secrets.**
Templates ship for UniFi Protect, GitHub, a generic bearer-token API, and an OpenAI-compatible API.
*Why:* Building on OpenShell's own profile format shows real use of OpenShell, and it lets anyone add a service in about 20 lines. **Spike:** a service a profile cannot express falls back to a small trusted adapter that holds the key (D15).

**D10. Clients are registered.**
Each client has its own Pirlo credential and controller-managed OpenShell workspace. Pirlo verifies the sandbox assignment against both its own records and OpenShell. It labels the agent and task names as client-asserted, even when a plugin supplies them from session context.
*Why:* This is honest about what Pirlo can verify (the sandbox) and what it trusts the client for (agent and task names).

## Trust and approvals

**D11. The OpenClaw agent machine is not trusted to grant access.**
OpenClaw can request access, relay a link, and receive the result. It cannot submit an owner decision, attach credentials, or change policy.

**D12. Pirlo owns a small, authoritative web console.**
It has Vault, Active access, Activity, and an approval inbox. Pirlo renders the authoritative request using its stored operation and parameters.
*Why:* A compromised client must not be able to misrepresent what the owner is authorizing.

**D13. The owner approves in Pirlo, independently of OpenClaw.**
The dashboard links to a pending request. Pirlo authenticates the owner, then atomically records one decision bound to the client, task, sandbox, resource, operation, policy revision, output destination, and deadline. The owner may shorten the duration. A stale decision cannot overwrite the accepted one. A changed request needs fresh approval.
*Why:* The client can correlate a request but cannot vouch for the owner. A future in-client approval would need independent proof, such as a passkey signature over a challenge bound to the exact request. **Spike:** S4.5–S4.7.

**D14. Only Pirlo can attach a credential to a sandbox or change sandbox policy.**
Keep gateway management credentials on `pirlo-control`. Pirlo provisions each sandbox and grants execution access only to that task. Prefer a short-lived sandbox session token. **Spike:** S3 tests whether the OpenClaw backend can use it. Otherwise a control-side launcher runs the job and relays bounded results. If neither works, stop the integration.
*Why:* An operator can [export real runtime credentials](https://docs.nvidia.com/openshell/how-it-works/providers/overview#retrieve-runtime-credentials). Filtering selected management calls cannot establish isolation on its own. Gateway interceptors may provide defense in depth.

**D15. Credential insertion is direct, with a trusted-adapter fallback.**
OpenShell's proxy inserts the key on matching requests, and the worker holds only a placeholder. **Spike:** if substitution, the custom header, TLS inspection of the self-signed upstream, path rules, or detach-based revocation fails, that piece uses an adapter that holds the key and exposes fixed operations. The post says which.

**D16. The Pirlo console authenticates the owner through Tailscale Serve identity on `pirlo-control`.**
The quickstart binds the console to localhost behind a one-time admin token printed at setup.
*Why:* Strong identity with no extra setup for the demo, and an honest local default.

**D17. A scheduled close and a hard deadline have different guarantees.**
Persist the absolute deadline before activation. A controller timer starts closure. The console warns that an outage can delay it. Before admitting new work on startup, reconcile grants against managed sandboxes, attachments, and applied policies. Close expired, inconsistent, interrupted, and orphaned assignments. Retry cleanup idempotently. Keep unverifiable workers isolated and visible. Never extend the deadline on restart.
*Why:* Recovery limits the duration of stale access. A hard cutoff needs independently expiring credentials or a trusted check on every request. **Spike:** S7.4–S7.5.

## Secrets

**D18. OpenShell's credential store is the vault.**
For direct insertion, provision the key on the control machine through OpenShell. Pirlo references the provider by name. An adapter that holds the upstream key is a separate custody model and must be identified as such.
*Why:* Minimize copies and keep raw keys out of agent processes. **Spike:** S1.2 tests metadata reads and the dedicated credential export operation with the actual client privileges. A failure blocks use of real keys.

**D19. OpenShell's encryption key stays in its default location,** a permission-restricted file on `pirlo-control`. The post states that root on that machine can read it.
*Why:* That is within the trust model for a proof of concept. Sealing the key to a virtual TPM is an optional extra.

**D20. Application configuration and logs exclude plaintext secrets.**
The loader's schema has no field for a credential value and rejects token-shaped strings. Setup reads keys with hidden input and passes them to `openshell provider create --credential NAME`, the environment-lookup form. `gitleaks` runs before each commit and in CI. Logs and the audit store hold no values, placeholders, or raw headers.

## OpenClaw client

**D21. An orchestrator delegates to two workers.**
The orchestrator runs with no exec or Pirlo tools. Only workers can request grants. Test `sessions_spawn` with `sandbox: "require"`, per-session isolation, and automatic provider attachment disabled. Use the native backend only if it can honor D14. Otherwise use the control-side launcher with restricted OpenClaw tools and no host execution.
*Why:* "Approved agents that OpenClaw delegates to" is the product. Independent grants show that revoking one worker leaves the other working.

**D22. Each worker gets a fresh sandbox per session, recreated when its grant closes.**
*Why:* A disposable workspace per task. Recreation also clears any leftover policy or provider state, so "Closed" rests on more than a detach.

**D23. The plugin's tools are `pirlo_list_access`, `pirlo_request_access`, `pirlo_access_status`, and `pirlo_release_access`.**
The plugin derives agent and session from hook context and maps workers to their orchestrator with `subagent_spawned`. It pauses work while Pirlo awaits an owner decision. A dashboard card links to Pirlo. Resume only after checking the exact active grant. **Spike:** S4 checks hooks and pause behavior. If native pause cannot wait for Pirlo, use a pending request ID and status polling.
*Why:* A native OpenClaw approval event alone cannot activate a grant.

**D24. The owner talks to OpenClaw through the dashboard's built-in chat only.**
*Why:* One conversation keeps both tasks together. The owner follows links to Pirlo for decisions.

**D25. Agents run on a local model first, `qwen4-35b-a3b`, with a hosted Claude model as the fallback if tool calling is unreliable in the spike.**
*Why:* Local fits the self-hosted story. The model provider is disclosed either way.

## Demonstration

**D26. The demonstration service is the owner's real UniFi Protect system.**
It has one PTZ camera. Judges can try the same flow with a bundled mock or their own service.

**D27. Two workers share one vault item through two grants.**
- **Front-Door Checker:** `POST …/cameras/{camera}/ptz/goto/1` (API slot 1 is UI preset 2, *Front Door*), then `GET …/cameras/{camera}/snapshot` (640×360 on this camera). The image goes to the vision model.
- **Camera Status:** `GET …/cameras` only.
- **Denied:** each worker using the other's operation, any other preset, and `PATCH …/cameras/{camera}` (a harmless rename).

*Why:* An allowed write next to a denied write on the same key, separated only by method and path rules, is the clearest proof of OpenShell enforcement. The Integration API has no REST endpoint for past events, and the README excludes streaming, so event reading is left out.

**D28. Pirlo uses a dedicated Protect account with the narrowest working role.**
**Spike:** S5.1 verifies the required permissions. Disclose any need for admin rights. Prove write denial against a mock before the staged camera demo.

**D29. Existing camera automation is paused by hand while recording.** Pirlo does not touch the owner's other setup. Auto-tracking may be turned off for the recording, since the camera also returns home after 30 seconds.

**D30. Vision runs on the local `qwen4-35b-a3b` model, called directly rather than through a router.**
*Why:* The image never leaves the demo host, the worker's policy has one fixed destination, and it avoids an unproven image path. The single inference slot may add a short wait.

**D31. The video is a 3–4 minute screen recording with voiceover.**
It walks through the demonstration table in the README: delegation, two independent Pirlo approvals, both answers, the denials from OpenShell's logs, a self-granting attempt, revoking one worker while the other continues, and Pirlo's activity view. The scene is staged, with no house number, street, or faces visible. No camera identifiers, hostnames, or addresses appear in the video, post, or repository.

## Packaging and submission

**D32. Judges get a one-command quickstart on Linux hosts that pass OpenShell runtime qualification.**
It includes OpenShell, Pirlo, a fresh OpenClaw with an orchestrator and two workers, and a mock Protect-compatible service. A second step swaps in their own service and key. It is documented as less isolated than the two-VM layout.

**D33. The repository becomes public at submission under Apache-2.0,** after checking that no hostnames, network names, camera identifiers, or keys appear in the code or the history.

**D34. The post follows the official submission template.**
It opts into the North Pole Security Award, includes the optional agent-session transcript, and discloses the model providers, paid services, and third-party code. The design work began after the contest opened (first commit Dec 16, 2026, 9:07 PM PT, after the noon PT start), so there is no pre-existing work to declare. The OpenShell feedback survey must also be submitted by the deadline.

## Grant enforcement

**D35. Activation requires the effective policy to match the grant.**
Keep untrusted execution gated during provisioning. Compare the final executable, endpoint, method, path, credential placement, and inference permissions against the approved template, including provider-contributed rules. Wait for the assigned sandbox to acknowledge that state. If the comparison fails or the deadline passes, begin cleanup. Require a new decision for scope changes.
*Why:* An attached profile can contribute its own [policy layer](https://docs.nvidia.com/openshell/how-it-works/providers/profiles). A matching base revision alone is insufficient. **Spike:** S2.6–S2.7.

**D36. Approval describes all permitted calls and views.**
The PTZ operation allows repeated preset moves and snapshot reads in any order. The camera can move independently, so any current view may be returned. Show both facts in the approval. Reserve single-use or view-specific promises for integrations that enforce them.
*Why:* Route permissions do not count requests or determine where a camera is pointing. A future trusted adapter could check the view and atomically consume a use before forwarding. **Spike:** S2.8.

**D37. The OpenClaw lab uses a control-side launcher and an explicit execution tool.**
The [native backend](https://docs.openclaw.ai/gateway/openshell) expects the OpenClaw gateway to manage the sandbox lifecycle. For this lab Pirlo owns management and runs the worker's code in the assigned sandbox (D38). The plugin's fifth tool, `pirlo_execute`, submits the grant ID and the code. Side effects require an explicit call. Status polling is read-only.

The parent denies Pirlo tools and grants [delegation](https://docs.openclaw.ai/tools/subagents/tool-policy) to the two configured roles. The plugin checks the child session at execution. Role tokens belong to one trusted OpenClaw gateway, which derives session proofs. This isolates tool calls across ordinary sessions. A compromised gateway could impersonate its workers. Test separate host boundaries before using real credentials. **Spike:** S3.2–S4.6.

**D38. Workers run their own code inside their sandboxes.**
Pirlo's launcher runs the Python a worker sends to `pirlo_execute` inside that worker's assigned sandbox. Pirlo picks the sandbox, interpreter and policy. The code picks the requests. The code holds a placeholder, and OpenShell decides which requests get the real key.
*Why:* A fixed program written by Pirlo is trusted code, so OpenShell would only be limiting Pirlo itself, and every new operation would need a new program. With agent-written code, OpenShell enforces the grant against untrusted code, and the denials shown in the demonstration come from the agent. The runner caps output at 4,000 characters and replaces the placeholder in it. That is hygiene and the code can bypass it. The output is untrusted data. The 4,000-character cap applies per call, so a small image or pieces of one across calls can still come back. Pirlo's activity log records each run with the exit status the code reported, which Pirlo cannot verify. CI evidence of enforcement comes from scripted test calls and the test receiver's records, never from arbitrary worker output. **Spike:** S2.3, S2.4 and S3.2 now apply to agent-written code.

**D39. One tool call covers the owner's decision.**
`pirlo_request_access` waits until the owner decides in Pirlo and the grant is verified, then returns `active`, `denied` or `timed_out`.
*Why:* A model that must keep calling a status tool can give up or invent a result. OpenClaw's native plugin approval was considered and rejected. It needs a person to resolve the card in OpenClaw. A plugin can resolve only a decision the card offers, so a card that offered only Deny could never be released automatically. And a card with Allow would give OpenClaw a second approval control with no authority behind it.

**D40. Operations files are loaded strictly and admit only exact routes.**
Pirlo builds every policy, binding and console text from one operations file per service, selected by `PIRLO_SERVICE`. The loader rejects unknown fields, values shaped like credentials, unpinned images, and routes with wildcards, encoding, empty segments or dot segments. Errors name the field, not the value. Parameters are fixed when the file loads.
*Why:* With agent-written code (D38), the path the owner reads must be exactly the path OpenShell matches and the service receives. Exact paths close the gap between the two path parsers. In S2.4 every crafted path aimed at a forbidden route was refused or dropped. They do not cover the rest of the request. OpenShell matches only the method and path, so a query string or an `X-HTTP-Method-Override` header still reached an approved path with the key. An operations file therefore suits only services whose query parameters and headers cannot turn an allowed route into a different action. Others need a trusted adapter (D15). Rejecting secret-shaped values keeps a pasted key out of the repository and out of error logs.

**D41. The console renders each request from its saved scope.**
The one-tap card shows the operation's description from the operations file. Details show the destination, provider and exact routes from the grant's saved policy. Role and provider names are never used to choose the text. If the scope does not have exactly one provider with one bound endpoint, the console says it cannot show the scope and offers only Deny.
*Why:* The owner must approve what OpenShell will enforce, for any service, not a caption written for the camera demo.

## Vault

**D42. The owner adds, tests, rotates and removes a service key from the console. Pirlo keeps only metadata.**
A service file with a `vault` section names an adapter: the allowed destinations and ports, the owner-supplied fields with their formats, and one read-only test route. The owner enters the destination, the fields and the key on the console. Pirlo passes the key to `openshell provider create` or `update` in the child process's environment, never on a command line, and stores the provider's fingerprint (ID, type, key names and resource version) without the value. One active key per controller in this version. Records are keyed by a stable item ID and the adapter. A second adapter in CI proves that adding a service needs only a new file.
*Why:* OpenShell remains the only store for the key (D18). The owner can replace a leaked key without a shell, and agents never see the onboarding flow.

**D43. Key changes fail closed.**
Pirlo refuses to rotate or remove a key while any grant on it is approved, provisioning, active, closing or awaiting confirmed cleanup, and while a test is running. Rotation and removal deny pending requests with `credential_changed`. Every grant binds the item ID and revision. Before provisioning, on execution and on restart, Pirlo compares the OpenShell record with the stored fingerprint. While a grant on the key is live, Pirlo also compares every 15 seconds. A change made outside Pirlo marks the key as changed, closes every live grant on it with `credential_changed`, and blocks new requests until the owner rotates it. Pirlo never adopts a provider it did not create: it records the OpenShell provider ID, and rotation refuses a provider with any other ID, so a recreated provider must be removed and added again. An add saves a blocked item before OpenShell is touched, and deletes the provider on failure only when this add created it. If that cleanup cannot be confirmed, the blocked item stays on the console so the owner can remove the key. Grants also check that the saved destination still satisfies the adapter the controller runs with.
*Why:* An approval covers one key at one destination. A key that changes under an approved grant would be a different authority than the one the owner reviewed.

**D44. The test sends one request through injection in a throwaway sandbox.**
The test provisions a probe sandbox with only the adapter's test route, runs a fixed Python program that makes one HTTPS request with certificate verification and no redirects, and reports `ok`, `key_rejected`, `denied`, `upstream_error`, `unexpected_status`, `tls` or `unreachable`. It never prints a response body. If the sandbox cannot be confirmed removed, the Vault stays busy and retries cleanup until it is.
*Why:* The test proves the same path a grant uses: the placeholder, OpenShell's header substitution and the destination policy.

**D45. Destinations are pinned by address and verified by certificate authority. Certificate pinning is not supported.**
A private-address adapter accepts only RFC 1918 IPv4 addresses, and the grant policy restricts the resolved address with `allowed_ips` to that single address. OpenShell 0.1.12 verifies upstream TLS against the system roots plus the gateway's `additional_ca_bundle`, which is read when the gateway starts. A self-signed console therefore needs its certificate or issuing authority added to that bundle at installation, with its fingerprint checked by the owner beforehand. OpenShell has no per-provider pin, and Pirlo cannot enforce one on the injected path, so this version does not offer pinning. A certificate that fails verification makes the test report `tls` and every grant request fail.
*Why:* A pin that only Pirlo checked, outside the path that carries the key, would not protect the key. The Vault lab covers an IP-literal destination: the shipped Protect adapter reaches a private IPv4 console on port 443 with `allowed_ips` [/32] and a lab CA, and a host name or another port is refused.

## Multiple agents

**D46. Several services and many Vault items run side by side, one item per sandbox.**
`PIRLO_SERVICES` loads several service files. Each Vault item gets its own OpenShell provider, named `<service>-<8 hex>`, so two consoles of one adapter never share a key. A grant's scope names its service, resource, provider, credential variable, binary and image, and the runtime takes all of them from the scope. A sandbox therefore holds one item revision and one operation. Rotate, remove, test and drift checks apply to one item: a live grant on one console does not block a change to another. A grant recorded by an earlier version has a different scope shape and closes as `verification_failed` at restart.
*Why:* An approval covers one key at one destination for one operation. Separate providers keep that true when one owner has two consoles of the same kind.

**D47. A paired gateway is trusted to say which of its agents is asking. The model never is.**
The owner creates a pairing code from the console. It is 12 characters (60 bits), lasts five minutes, works once, and is stored only as a hash. Ten refused attempts burn every open code. The OpenClaw plugin trades the code for a gateway token, which is also stored hashed and can be revoked from the console. The plugin reads the agent and the session from its runtime, never from tool input, and reports the agents configured there. Each newly seen agent gets a fresh enrollment ID and no access. An agent that leaves the configuration loses its rules and live grants. If it comes back under the same name, it is a new enrollment with no access, and the same name behind another gateway is a different agent. Trust boundary: a compromised gateway can act as any of its own enrolled agents, within the rules the owner set for them. It cannot act as another gateway's agents, set rules, or decide requests. A controller runs either in paired mode (`PIRLO_PAIRED=1`) or with the legacy per-operation lab tokens, never both.
*Why:* An agent's identity has to come from somewhere other than the model it runs. The gateway is the narrowest component that knows it, and revoking its token removes everything behind it.

**D48. The owner's rules are a grid of agent × resource × operation: Never, Ask every time, or Automatic until a chosen time.**
Never is a stored rule that refuses the request and hides the operation from the agent. *(Amended by D51: a cell with no rule is undecided, not Never.)* Ask creates a request the owner approves or denies. Automatic approves at once. It always has an end the owner picks (1 hour, 8 hours, 24 hours or 7 days), and an automatic grant's deadline is never later than the rule's end. When an Automatic rule reaches its end, it falls back to Ask and the audit log records `automatic_ended`. Every rule also caps grant length at or below the operation's own limit. Edits check the rule's revision, and only the owner can make them. The rules are checked again at the request, the owner's decision, activation, every execution and restart, and right after any change. A change that no longer covers a grant closes it, and denies a pending request, with `policy_changed`. A narrowing of this kind includes clearing the rule, Automatic becoming Ask, a shorter limit, an earlier end, removing the agent, unpairing its gateway, or removing the Vault item. Policy changes go to an append-only audit table.
*Why:* Access that the owner no longer intends should stop at the next step that could use it, not at the grant's natural end.

**D49. One request per tool call, sessions kept apart.**
In paired mode the grant's client is the gateway, enrollment and session digest. The task is a digest of the enrollment, session and tool call ID, so a retried call returns the same grant. Each new call is a new request, which lets one agent hold two grants in a session and request again after releasing one. Another session, or another agent, gets 404 for a grant it does not own. A trusted terminal event for a session denies that session's pending requests (`session_ended`) and releases its live grants; it never touches another session. Expiry remains the backstop.
*Why:* Uniqueness per session blocked a second grant. Uniqueness per call keeps retries safe without that limit.

**D50. UniFi Network is a read-only adapter beside Protect.**
`services/network` offers two GET operations from the official UniFi Network API 10.6.102: list the site's connected clients, and list sites. The owner enters the console's private address and the site ID, a canonical lowercase UUID. That format is exempt from the key-shape check, because every UUID looks high-entropy. Pagination (`offset`, `limit` up to 200) and `filter` are query parameters, which OpenShell passes through because it matches the path only (S2). On these read routes they only narrow what is read. **Not verified against a live console:** the `/proxy/network` prefix and the `X-API-Key` header are assumed by analogy with Protect on the same consoles, and the official spec declares no security scheme. CI uses a mock (`services/network-lab`). One client's details (`/v1/sites/{siteId}/clients/{clientId}`) is left out: an operations file allows exact paths only, and a per-client field would need the owner to enter each client.
*Why:* Network state is useful context for camera checks, but a write to the network controller is a far larger authority than a camera preset. Read-only operations keep this adapter's worst case to disclosure of the client list, which the owner approves per agent.

## Agent experience

**D51. An undecided cell can be asked for once; the owner's answer becomes the rule.**
A cell with no rule is undecided. While the owner's switch *Agents may ask for anything not decided* is on (the default), an agent may request an undecided operation. The request arrives as a first-request card with Never, Deny and Approve. Approve grants it and keeps Ask for that cell, with a longest duration of at least two minutes, up to the operation's own limit. Never denies it and stores Never, which hides the operation from that agent and refuses it from then on. Deny refuses this one request and leaves the cell undecided. Automatic is never set from a card; it stays a deliberate choice on the Agents page. One first request per cell waits at a time (429). A grant approved while its cell is still undecided stands only while the switch is on; turning the switch off closes such grants with `policy_changed`. The owner can put any cell back to undecided. Upgrading leaves earlier "no rule" cells undecided, so with the switch on an agent may ask for them.
*Why:* Requiring rules before the first request made the agent's first contact a dead end and the owner's first task a grid of choices for operations they had not seen used. Asking at the moment of need puts the decision where the owner has the most context, keeps every first use behind an approval, and turns each answer into a rule without a separate settings visit. [Agent experience](agent-experience.md) records the reasoning.

**D52. Agents learn what Pirlo offers from the service files, every turn, in a bounded note.**
Before each turn that may call Pirlo's tools, the OpenClaw plugin adds a short note to the agent's system context: one line per service, taken from the service file's required `description`, and each operation with how it starts (owner approves, starts at once, or first request). Past 12 services or 40 operations it names the services only. It says Pirlo is the only way to these services and not to look for keys or log in directly. Refusals return a `next` line saying what to tell the user. `pirlo_run` requests, waits, runs once and always releases, so a one-off question takes one tool call. The four separate tools stay for longer work.
*Why:* With tool search on, an agent sees tool names only, and a general agent asked about "my cameras" reaches for the network first. The note costs a few lines per turn and nothing per service beyond its sentence; every word of it comes from the service author or Pirlo's generic text, so no service is special-cased in code.

**D53. The console is a home-screen app that alerts the owner; the decision stays in the console.**
When a request waits for the owner (Ask or a first request), Pirlo sends a Web Push alert to each device the owner turned alerts on for. Tapping it opens the request card. Alerts are encrypted to the device (RFC 8291, checked against the RFC's worked example) and signed with a VAPID key Pirlo generates and keeps (RFC 8292). Subscriptions are owner-only, limited to Apple, Google, Mozilla and Microsoft push endpoints so the controller cannot be made to post elsewhere, and capped at ten devices. The alert names the agent, operation and service, never the agent's purpose or values. The service worker caches nothing. Considered and not chosen: OpenClaw's native plugin approvals, which can prompt in OpenClaw's apps and chat channels but decide inside the gateway, where Pirlo cannot tell the owner's tap from a compromised gateway's; and a native app, too slow to ship.
*Why:* Asking every time only works if the owner notices the request. A phone alert makes Ask practical without moving the decision out of the one place Pirlo can verify the owner.

**D54. A run can return files, which the plugin saves where the agent can send them.**
An agent asked for a camera snapshot. The run returned only text, 4,000 characters at most, so the 54 KB image came back cut off, and the agent spent further runs and sandboxes trying to move it through in pieces. Any API that returns a file (a snapshot, a PDF, an export) has the same problem. Now the runner gives the code a fresh folder (`PIRLO_OUT`) and returns up to five regular files from it, 3 MB in all; links and extras are skipped and named in the output. The controller checks the set again (names, base64, sizes), types each file from its bytes, and records only the count and size. The plugin writes them, owner-only, to a new folder in the agent's workspace and returns paths, so the bytes never enter the model's context and OpenClaw's own media rules decide what can be sent. The request card says files return, so the owner approves what leaves the sandbox. Long text now keeps its start and end, and a second run on a busy grant gets 423 with "one run at a time" instead of a 409 that read as "the grant ended".
*Why:* Results the agent cannot use turn into retries, more sandboxes and guesswork. Files are the same data the code could already print; bounding them and saying so on the card keeps the owner's approval accurate.

**D55. A request can name a list of values or any value, and the owner always decides those; agents learn the rules from the prompt and a skill.**
An agent asked to find which saved position of a pan-tilt camera shows the front door could only request one position per grant, so a search meant one approval per position, and its loop over twelve positions in one grant was refused eleven times. A request may now give an input a list of 2 to 20 values, or `"*"` for any value. A list opens one exact route per value. `"*"` on an input with a device list becomes that whole list, each opened exactly. On an input with no list, such as a preset number, it opens one path segment written `?*`: in OpenShell 0.1.12 a bare `*` also matched an empty segment, so `goto/` reached the service with the key, and `?*` (one character or more, never a slash) closed that (lab S2.5, which also checks another camera, deeper paths, dot segments, encoded slashes and `;` parameters stay closed). Request values cannot contain glob characters, so `?*` is the only glob Pirlo writes. A list or `"*"` always waits for the owner, even under an Automatic rule, which covers one value at a time. The card marks such values and says the agent may use any of them during the grant; the phone alert adds "several values" without agent text. A grant is still capped at 64 routes.
The same session showed agents learning Pirlo's rules too late: the first five runs used a missing library, saved a file outside `PIRLO_OUT`, and printed an image as text. OpenClaw adds a plugin's `promptGuidance` to the system prompt whenever its tools are callable, including through tool search, while the per-turn note (D52) needs conversation access, which an owner may keep off. The guidance now carries five short rules (one run per task, standard library only, files in `PIRLO_OUT`, name every input, lists or `"*"` to search), and the plugin ships a `pirlo` skill with the code pattern, how to read Pirlo's answers, how to search for a value (the code decides when the data can, and the user only when a person must judge), and to keep private results on the machine. The skill loads only when the agent opens it.
*Why:* A search is a normal task, and one approval for a visible list is both fewer taps and a clearer decision than a dozen single ones. Teaching the agent before the first run saves the owner more approvals than any correction after it.

**D56. A refused request says which input and why, and a list of one is that value.**
The first real session after D55 took five approved runs where two would do. Twice the agent sent a list holding one position, which the 2-to-20 rule refused with only "Pirlo refused the request's inputs", so it guessed until it sent the bare value. It also listed the cameras again although `pirlo_list_access` had already given the device's whole list. Now repeats in a list are dropped and a list of one is that one value, so the shape no longer matters. A 400 or 422 carries a `reason` that names the input and the rule (its format and length, an option id, the 20-value limit, the 64-route cap, a missing input), and the plugin hands it to the agent as the error. The reason is built only from the service's own input names and rules, never from what the agent sent. The skill says the options are everything the device reported at the last key check.
*Why:* A refusal costs no approval, but a vague one costs the agent guesses and the owner time. A rule the agent cannot see is a rule it will break again; one it is told can be fixed on the next call.

## Website logins

**D57. Pirlo signs in to a website itself, takes the password away, and then hands the agent the signed-in browser.**
The owner saves a website, user name and password as a Vault item, held as an OpenShell provider like any key. For an approved grant, Pirlo runs its own sign-in program in the grant's fresh sandbox, before any agent code is there. The program types OpenShell's placeholder into the page. With `request_body_credential_rewrite`, OpenShell puts the real password into the form as it leaves, only toward the hosts the owner allowed; a page that posts it anywhere else is stopped and reported. Pirlo then sets the approved policy, which has no credential binding, detaches the provider, and checks with OpenShell that no provider, binding or variable is left. Only then is the grant active and the agent's JavaScript runs with a signed-in Playwright `page`. *View pages* allows GET, HEAD and OPTIONS; *Use the account* allows every method; both are limited to the login's own hosts, for the browser program only.
Facts from OpenShell 0.1.12 that shaped it: a credential is inserted into a JSON body unescaped, so the provider holds a second copy of the password escaped for JSON; the image's own environment is not passed on; Chromium's zygote cannot start page processes; OpenShell's per-sandbox CA is trusted in Chromium by its key only, so any other certificate still fails.
*What this does not do.* The agent's code can read the session cookies in its browser, as it could read any page. A cookie it prints or posts outlives the grant until the website ends the session, because Pirlo deletes the browser but does not sign out yet. View-only is by HTTP method, so a site that changes something on GET is not covered. Codes, CAPTCHAs, passkeys, sign-in with another provider, WebSockets and sites on private addresses are not supported. After a refused password no grant tries it again until the owner acts, because repeated tries lock accounts. The earlier roadmap asked that no unrestricted browser or cookie reach the worker; that would need Pirlo to script every website itself, so this version discloses the session on the approval card instead.
Considered and not chosen: giving the agent the placeholder to type (the agent could post it to any page on the allowed host, and a page that echoes the form would show the real password); injecting a saved cookie per request (OpenShell binds one header, and sites renew cookies); and a browser outside OpenShell driven over a socket (a second enforcement point).
*Why:* A password is broader than an API key: it can change the account and is often reused. Using it once, where no agent code exists, and proving it is gone keeps the promise the key flow makes. The session that remains is limited by OpenShell to the owner's chosen hosts and methods, and by the grant's time in the sandbox.

## Kinds of credentials

**D58. A service may take a bearer token. The owner chooses how the key is sent, and the word `Bearer` is never part of the secret.**
A service file's `credential` may say `scheme: bearer`, which is allowed only with the header `Authorization`. One trusted profile, `pirlo-bearer`, serves OpenAPI imports, MCP servers and hand-written files. The loader accepts that profile only with its exact variable, header and scheme. OpenShell 0.1.12 swaps the placeholder where the client wrote it and adds nothing (S2.9), so whoever sends the request writes `Bearer `: Pirlo's key test, pick lists and MCP client do it in code, and an agent copies `headerValue`, a Python expression listed with each service.
- **Importing.** An OpenAPI description may show that an operation accepts a bearer token, and nothing more. Pirlo starts on bearer only when the description lists bearer and no `X-API-Key`. The owner can change it, and the review shows the header before saving. Operations that need another kind of key are listed as not importable. The API's `register` treats a missing `auth` as `X-API-Key`, so nothing becomes a bearer service by omission. For MCP, the owner's selection file says `"auth": "bearer"`.
- **The token.** The owner pastes it alone. A pasted `Bearer …` is refused with a hint and never trimmed silently, so what OpenShell stores is what the owner typed. A bearer token may have 4,096 characters. API keys keep the 512 limit. Signed tokens often pass 512, OpenShell stores up to 8,192, and 4,096 stays below the header limits common in web servers.
- **What did not change.** `X-API-Key` imports generate the same files, IDs and revisions, which a test compares byte for byte. Saved imports, rules and Vault items load as before. `scheme` appears in a grant's scope only for a bearer service. Pirlo's own programs now send `User-Agent: Pirlo`, because some APIs, GitHub's among them, refuse requests without one.
*Limits.* OpenShell does not enforce the scheme: agent code can also send the token bare or in another form in `Authorization`, only on the approved routes of the service that already holds it. A service that repeats request headers in its replies would show the token to the agent, as with any key. Tokens don't renew: when one expires, **Test** reports it as rejected and the owner pastes a new one. Not supported: OAuth and OpenID Connect sign-in, basic auth, keys in the query, path or a cookie, an API key declared in `Authorization` without the bearer scheme, and operations that need two credentials at once. The controller and the plugin must be updated together, because an older plugin does not tell agents to write `Bearer `. Checked against synthetic services only.
Considered and not chosen: storing `Bearer <token>` as the secret (it would work with the old code, but the owner must know to type it, and agents could not tell what the value holds); a free choice of header and prefix per service (it lets a mistaken import send a key somewhere unusual, and nothing in this step needs it); and letting the description's scheme decide (it is untrusted data and never an authorization).
*Why:* Many services accept only a bearer token, so without it their descriptions cannot be imported. Keeping the scheme beside the header, in files the owner reviews, adds that without giving a description or an agent any new say over where a key goes.

## Sandbox limits

**D59. Every sandbox gets one processor and a fixed amount of memory: 512 MiB, or 2 GiB for a website login's browser.**
Pirlo sets both when it creates a sandbox, for grants and for its own key tests. OpenShell's Docker and Podman drivers apply them as hard limits on the container that runs agent code, beside OpenShell's own limit of 2,048 processes. A program that uses too much memory is stopped by the kernel, and the agent is told that this may be why nothing came back. One processor for every sandbox, because Docker refuses a limit above what the machine has, so any larger number would break every grant on a smaller machine.
*Limits.* The caps are per sandbox, so many grants at once can still fill a small machine. Where the machine has swap, Docker lets a container swap as much again as its memory cap. Disk use is not capped. OpenShell's MicroVM driver ignores both settings and uses its own. The sizes are the same for every service.
*Why:* Agent code is untrusted, and it shares the control machine with Pirlo and OpenShell. Without a cap, one runaway program could slow down or stop the parts that end access.

## Future direction: service onboarding

This records the owner's direction for adding services. It is not built in this version, and the service and operation abstractions above are kept so it can be added later without changing grants.

- **Default: import an OpenAPI description.** The import is deterministic. The owner selects operations, reviews each exact method and path, and confirms a trusted destination. A description is untrusted data and never an authorization. It cannot grant anything by itself, and neither can an updated description. Each change goes back to the owner.
- **Unsupported constraints are flagged.** If a description needs something an operations file cannot express, such as path wildcards, method-override headers or query parameters that change the action, the import says so. It never quietly drops the constraint.
- **Advanced: curated profiles.** Profiles like Protect keep narrow, reviewed resource constraints that an import cannot infer.
- **Last resort: a broad destination plus an HTTP method.** This is for services with neither a description nor a profile. The owner must choose it explicitly, and an import that fails never falls back to it.
