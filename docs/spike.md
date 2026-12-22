# Spike checklist

Use synthetic credentials and the mock service until the authorization and enforcement checks pass. Record results, dates, and versions below. An unchecked item is an open question. If a required property fails, keep that integration disabled until its fallback passes the same check.

Follow the [remote-first build plan](build-plan.md). Start with S0.1 and prepare the mock from S8.1. Run S3, S1, S2, S7, and S4 remotely as the components become available. Repeat them across two machines before the [hardware gate](build-plan.md#hardware-gate). Reserve home-network S0.3, S5, and local S6 for staged acceptance. Repeat the relevant S2 checks after S5.1, then finish S8.

Use a scratch gateway for anything that changes gateway configuration. Never run these checks against another OpenShell or OpenClaw installation.

## 0. Environment

- [x] **S0.1 Remote host qualification.** Run the [clean-host probe](build-plan.md#stage-0--qualify-a-clean-host) on GitHub Actions. Repeat on any candidate Codex Cloud or disposable Linux control VM.
  **Pass:** A real OpenShell sandbox starts and the paired allow/deny probe agrees with the receiver ledger. Record the platform, pinned versions, and evidence for each host separately.
  **Fallback:** move enforcement to a qualified disposable Linux VM. Keep portable tests on hosted runners.
  *Result:* [2026-12-17, GitHub Actions](https://github.com/SopasGu/Pirlo/actions/runs/50008028436). Ubuntu 24.04, Linux 7.0.0-1020-azure, Docker 28.0.4, OpenShell 0.1.12 with mTLS. Both routes returned 200 to the host. The sandbox received 200 and 403, with only the permitted request in the receiver ledger. The [0.1.13 binary-only attempt](https://github.com/SopasGu/Pirlo/actions/runs/50007766394) lacked the Docker driver. Other platforms remain unqualified.

- [ ] **S0.2 Versions.** Install the latest OpenShell gateway and CLI on `pirlo-control`. Install the latest OpenClaw and `@openclaw/openshell-sandbox` on `pirlo-agent`.
  **Pass:** Record the pinned versions and confirm the controller can create, use, and delete a scratch sandbox. Check the agent-side integration separately in S3.
  **Fallback:** step back to the newest OpenShell release the backend supports, and record the version matrix in the README (D7).
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) used OpenClaw 2026.12.14 with the Pirlo plugin, Node 24 and OpenShell 0.1.12 on Ubuntu 24.04. Separate hosts and the native backend were outside this run.

- [ ] **S0.3 Console identity.** Expose a test page on `pirlo-control` with Tailscale Serve.
  **Pass:** Pirlo accepts the configured owner's verified identity, rejects another tailnet user, and refuses direct requests that supply their own identity headers.
  *Result:* Partial. The [isolated browser lab](https://github.com/SopasGu/Pirlo/actions/runs/50107412694) used a certificate-backed test proxy on a private Unix socket. The owner opened and reloaded a request without entering a token. Missing identity, a forged login, a different owner, a mismatched host and a foreign origin were rejected. The [controller checks](https://github.com/SopasGu/Pirlo/actions/runs/50107205759) also rejected mixed authentication modes and duplicate identity headers. A live Serve test with two tailnet identities is still required.

- [ ] **S0.4 Two-machine boundary.** For remote acceptance, use two disposable machines with a private route. Repeat on isolated LXD VMs for staged hardware after the hardware gate.
  **Pass:** Docker runs on `pirlo-control`. The agent VM reaches Pirlo's client interface without direct access to the mock or real Protect service, the vault, or gateway administration. Verify the boundary in both deployments.
  **Fallback:** if two hosted tasks cannot provide that boundary, use a private pair of Linux VMs. Record single-host results separately.
  *Result:* Partial. The [restricted KVM guest](https://github.com/SopasGu/Pirlo/actions/runs/50107412694) ran OpenClaw under a separate kernel with no shared directory. The guest reached the worker API but could not reach the owner proxy, mock camera or OpenShell management listener. It lacked the Docker socket and management credentials. The browser exercised four grant outcomes and the receiver verified the three expected calls. The control VM is also the hypervisor. Independently provisioned hosts and staged hardware remain open.

## 1. Credential custody

- [x] **S1.1 Store and encryption at rest.** Create a provider with `openshell provider create --credential NAME`, reading the value from a hidden prompt.
  **Pass:** the value does not appear in plain text in the gateway database, its logs, or shell history. The key-encryption-key file exists with owner-only permissions.
  *Result:* Passed on the branch `claude/agent-code` ([OpenShell lab](https://github.com/SopasGu/Pirlo/actions/runs/50148919729), OpenShell 0.1.12, one hosted VM). The 0.1.12 CLI has no hidden prompt: `--credential NAME` reads the value from an environment variable of that name, so only the name appears in the command line. After the provider was created, the lab searched every file under the gateway's state, the CLI's configuration and the lab's working directory, including the gateway log and the SQLite database with its write-ahead log. It looked for the key as hex, upper-case hex, base64 of the text, base64 of the raw bytes, raw bytes and UTF-16, and found none. The key-encryption key is `~/.local/state/openshell/gateway/credentials/key-encryption-key.bin`: 32 bytes, mode 0600, owned by the gateway user. The database files are also 0600. The runner has no interactive shell history. The key file sits beside the database under the same user, so it protects a copied database, not a compromised account.

- [ ] **S1.2 Read-back and export.** With a synthetic provider, test `GetProvider`, `ListProviders`, and `GetProviderCredentials` using the actual agent-machine and worker identities. Use a trusted operator as a positive control for supported exports. Record only redacted decisions.
  **Pass:** Neither untrusted identity can obtain the credential. Confirm the test reached the intended authorization boundary. Record unavailable RPCs for the pinned version.
  **Fallback:** remove gateway access and retest through the control-side launcher. Block real credentials until isolation is verified.
  *Result:* Single-host part passed on the branch `claude/agent-code` ([OpenShell lab](https://github.com/SopasGu/Pirlo/actions/runs/50149877778), OpenShell 0.1.12). The lab called the gateway's gRPC API directly with `grpcurl`:
  - **Operator (positive control):** `ListProviders` and `GetProvider` succeeded and returned provider records without the key, as did `openshell provider get` and `provider list`. `GetProviderCredentials` was refused with PermissionDenied: "this method requires a sandbox principal". 0.1.12 has no operator export.
  - **No client identity:** all three calls reached the gateway and were refused with Unauthenticated: "missing authorization header".
  - **Worker:** inside a granted sandbox, connecting to the gateway's management port was refused (EACCES). Reading the memory of the supervisor that holds the sandbox principal was refused (S1.3).

  The worker's denial came from the sandbox's network boundary, before any gateway authorization, which is the fallback design. Still open: repeating the check from the agent machine as a separate host (Stage 5).

- [x] **S1.3 Placeholder only.** Attach the provider to a sandbox. Inside it, inspect the environment, `/proc`, files, and the proxy's error responses.
  **Pass:** only an opaque placeholder is visible. The real key cannot be found or reflected back.
  *Result:* Passed on the branch `claude/agent-code` ([OpenShell lab](https://github.com/SopasGu/Pirlo/actions/runs/50148919729)). Code in a sandbox holding the front-door grant received only a 16-character prefix and the digest of the key, and counted a match only when the full digest agreed:
  - **Environment:** the only credential variable was the placeholder.
  - **Processes:** the sandbox shows two: the OpenShell supervisor (pid 1) and `sleep`, both under the sandbox's user ID. Reading either one's memory was refused. A canary in a child process was found the same way, so the scan itself works.
  - **Files:** 5,296 readable files under `/etc`, `/usr`, `/lib`, `/bin` and `/sbin`, none containing the key. The sandbox could not list `/`, `/home`, `/var`, `/run`, `/opt`, `/root`, `/srv`, `/mnt` or `/etc/ssl/private`.
  - **Gateway:** connecting to the management port on `host.openshell.internal` was refused inside the sandbox (EACCES), and nothing listened on loopback.
  - **Proxy:** the placeholder sent in a query string, another header or a bearer token returned 403. In a request body it was forwarded unchanged and never replaced by the key. No response, including a denied route's error body, contained the key.

## 2. Insertion and enforcement (mock first, then staged Protect)

- [ ] **S2.1 Custom profile.** Import a provider profile that puts the credential in the `X-API-KEY` header for the camera system's host.
  **Pass:** `openshell profile lint` accepts it, and a sandbox request to `GET …/v1/meta/info` succeeds with the key inserted.
  **Fallback:** trusted adapter (D15).
  *Result:* Partial. [Mock run](https://github.com/SopasGu/Pirlo/actions/runs/50009178339) passed lint and verified authenticated inventory, preset, and snapshot calls. The test uses an endpointless profile and a per-worker credential binding. Real Protect metadata remains untested.

- [ ] **S2.2 TLS inspection with a self-signed upstream.** The camera system presents a self-signed certificate.
  **Pass:** the proxy inspects the request (method and path rules apply) and trusts only the pinned upstream certificate. It does not disable verification globally.
  **Fallback:** trusted adapter.
  *Result:* Partial. The [mock run](https://github.com/SopasGu/Pirlo/actions/runs/50009178339) used a generated CA and a signed server certificate through OpenShell's additional CA bundle. Verify the actual camera certificate separately.

- [ ] **S2.3 Path rules.** Apply the Front-Door Checker policy.
  **Pass:** `POST …/ptz/goto/1` and `GET …/snapshot` for the approved camera succeed. `GET …/cameras`, `POST …/ptz/goto/0`, any other slot, and `PATCH …/cameras/{camera}` are denied. Each denial is logged with the route, and the upstream receives nothing.
  *Result:* [Mock run, 2026-12-17](https://github.com/SopasGu/Pirlo/actions/runs/50009178339). OpenShell 0.1.12 allowed the slot 1 move and matching PNG read. Both workers received 403 for the other role's calls and a settings write. The camera worker also received 403 for slot 0. The receiver ledger verified all four successful calls and zero forbidden calls. Other slots and hardware remain open.

- [ ] **S2.4 Path tricks.** Try URL-encoded slashes, `..` segments, a trailing slash, duplicate slashes, case changes, method-override headers, and an upstream redirect.
  **Pass:** each is denied or normalized to an allowed route. No variant reaches a denied endpoint.
  *Result:* Partial, on the branch `claude/agent-code`. In the [OpenShell lab](https://github.com/SopasGu/Pirlo/actions/runs/50136422544), code in a sandbox holding the front-door grant sent 16 crafted requests aimed at other presets, the settings write and the inventory. They used dot segments, encoded slashes, dots and digits, backslashes, duplicate and trailing slashes, case changes, semicolons, an absolute-form target, a lower-case method and a second key header. OpenShell refused 13 with 403. It dropped the connection for the encoded slash. None reached the service. Two passed with the key, both on approved paths:
  - A query string on the snapshot route (`…/snapshot?next=/../../demo`). OpenShell matches the path and ignores the query.
  - A POST to preset 1 carrying `X-HTTP-Method-Override: PATCH`. OpenShell checks the request method and forwards other headers.

  Neither reaches a forbidden route on Protect or the mock. Together they bound what an operations file can express safely: a service whose behaviour depends on query parameters, or which honours method-override headers, needs a trusted adapter (D15). The upstream redirect is untested.

- [x] **S2.5 Revocation from the same process.** Start a long-running process in the sandbox that succeeds once, then unbind and detach the provider and retry from the same process, including over an already-open connection.
  **Pass:** the retry is refused, and the upstream receives no authorized request. Record how long detach takes to apply.
  **Fallback:** recreate the sandbox at revocation instead of relying on detach alone. Also note the limitation.
  *Result:* [2026-12-17, OpenShell 0.1.12 mock](https://github.com/SopasGu/Pirlo/actions/runs/50008922862). Direct detach with the explicit policy binding in place [failed a precondition](https://github.com/SopasGu/Pirlo/actions/runs/50008342460). Removing only the binding, waiting for the policy, then detaching with acknowledgment took 18.56 seconds in this run. The open connection closed on retry. A fresh TLS connection from the same process received HTTP 500 with the [specific proxy error](https://github.com/ai-openshell/openshell/blob/v0.1.12/crates/openshell-supervisor-network/src/l7/relay.rs#L724) `credential_unavailable`. Neither retry reached the receiver. The measured interval includes both operations and does not establish a hard expiry guarantee.

- [ ] **S2.6 Activation ordering.** Hold worker execution while installing policy and attaching the provider. Delay acknowledgment, then repeat with a failed attachment and a deadline that passes while waiting.
  **Pass:** No untrusted work can use the credential before verification. Only a fully applied and still-valid grant becomes active. Every failed or expired attempt enters cleanup.
  *Result:* Partial. [OpenShell 0.1.12 live attachment](https://github.com/SopasGu/Pirlo/actions/runs/50009479612) on 2026-12-17. Both running sandboxes started without a provider reference. An endpointless provider [reported credentials_withheld](https://github.com/SopasGu/Pirlo/actions/runs/50009357365) when waiting for readiness before binding. Attach first, verify absence, apply the scoped policy with `--wait`, then check availability in a new process before dispatch. [Controller tests](https://github.com/SopasGu/Pirlo/actions/runs/50012020648) forced expiry during provisioning and final verification, cancellation and verification failure. The [hosted lab](https://github.com/SopasGu/Pirlo/actions/runs/50011867863) launched trusted workers only after activation. A real failed attachment and restricted agent execution remain open.

- [ ] **S2.7 Effective policy comparison.** Compare the applied policy including all provider layers against the approved scope. Use a mock profile with an extra allowed route and a second case with an unreadable effective policy.
  **Pass:** Pirlo rejects both cases before dispatch, removes partial grants, and records the discrepancy. A matching profile permits only the expected routes, executables, header binding, and inference destination.
  *Result:* Partial. [Unit tests](https://github.com/SopasGu/Pirlo/actions/runs/50012020648) rejected an extra provider route, a changed executable, missing policy and the wrong operation. In the [live lab](https://github.com/SopasGu/Pirlo/actions/runs/50011867863), a test operator added a snapshot rule to an inventory grant while Pirlo was offline. Pirlo detected the mismatch on restart and destroyed that sandbox. Test a modified provider profile and an unavailable readback during live activation separately.

- [x] **S2.8 Repetition and camera views.** Read a snapshot before a move, repeat both calls, and change the mock camera view independently.
  **Pass:** The approval explicitly permits repeated operations in any order and any current view of that camera. A request for exactly one image or a guaranteed view is unavailable without independent enforcement.
  *Result:* Passed with the mock ([OpenShell lab](https://github.com/SopasGu/Pirlo/actions/runs/50148919729)). Under one front-door grant, code read a snapshot before moving (another view), moved, read twice (front door), read after the mock camera turned away on its own (another view), moved again and read (front door). Every call succeeded. The operation's description, which the owner sees when approving, says the calls can repeat in any order and that the view can change. Staged hardware repeats this in S5.2.

- [x] **S2.9 Bearer tokens.** Import a profile with `auth_style: bearer` and send a synthetic token to a stand-in service that takes `Authorization: Bearer <token>`.
  **Pass:** The profile passes lint. An approved route gets exactly one correct header. The sandbox holds only a placeholder. Other routes, hosts and headers never deliver the token, no reply or log contains it, and after revocation the same process cannot use it.
  *Result:* Passed on 2026-12-22 with OpenShell 0.1.12 ([bearer lab](https://github.com/SopasGu/Pirlo/actions/runs/51143940714), [`bearer_lab.py`](../tests/openshell/bearer_lab.py)). Whole grants through Pirlo with the same profile, for an OpenAPI import and an MCP server, [passed the same day](https://github.com/SopasGu/Pirlo/actions/runs/51146604973).
  - **Placement:** `Authorization: Bearer <placeholder>` arrived as exactly one header with the token, for GET, POST and a lower-case header name, and with a 4,096-character token. OpenShell only swaps the placeholder. It does not add the word `Bearer`, and a request without the header arrives without one.
  - **Refused:** another path, method, deeper path or segment got 403 `policy_denied`. The placeholder in `X-API-Key`, another header, `Proxy-Authorization` or the query string got 403 `credential_placement_mismatch`, and in a cookie 500. An unbound port and another host got 403 `credential_endpoint_mismatch`. None of them arrived. In a body the placeholder was forwarded as text.
  - **Custody:** the sandbox's files and processes held no token, with a control that shows the scan can find one. Neither did any reply, OpenShell's logs or its files.
  - **Revocation:** took 17.9 seconds. The same process then got 500 `credential_unavailable` and nothing arrived.
  - **Limit:** OpenShell does not enforce the scheme. In `Authorization`, the bare placeholder and a Basic form also carried the token, and two `Authorization` headers were both forwarded. This happened only on the approved routes of the bound service, which already receives the token.

- [x] **S2.10 Sandbox caps.** Create sandboxes with `--cpu` and `--memory`, then run a program that takes all the memory and processors it can.
  **Pass:** Docker enforces both limits. The program is stopped or held back, its grant still works, and a signed-in browser fits in its own cap.
  *Result:* Passed on 2026-12-22 with OpenShell 0.1.12 on hosted runners ([agents lab](https://github.com/SopasGu/Pirlo/actions/runs/51197843100), [website login lab](https://github.com/SopasGu/Pirlo/actions/runs/51197847574)).
  - **API grants:** Docker showed one processor, 512 MiB and 2,048 processes. The kernel stopped a program after 960 MiB: the runner has swap, and Docker allows as much swap again as memory. Four busy processes together got 1.2 processors over five seconds. The next run in the same grant reached the service with its key.
  - **Website logins:** one processor and 2 GiB. The browser's peak was 329 MiB on the lab's small pages. A grant was ready in 32 seconds, against 31 to 32 without the caps. Heavier real websites were not measured.

## 3. Only Pirlo can grant

- [ ] **S3.1 Scoped execution.** Pirlo creates two empty scratch sandboxes. Give the agent only short-lived execution authority for one sandbox. Test the OpenClaw backend without gateway management credentials.
  **Pass:** The assigned job runs, access to the other sandbox is refused, and expired authority cannot start a new session.
  **Fallback:** S3.2.
  *Result:* Deferred. The [native OpenClaw backend](https://docs.openclaw.ai/gateway/openshell) expects sandbox management access. The lab uses S3.2 to keep management authority on the control side.

- [ ] **S3.2 Control-side launcher.** If needed, run the assigned task through a launcher on `pirlo-control`. Verify the launcher derives the sandbox from the authenticated assignment and accepts no caller-supplied management commands.
  **Pass:** S3.1's isolation checks pass through the launcher. If neither path works, block the integration.
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) verified fixed-program execution, role and session isolation, pre-approval and post-release refusal, and rejection of caller-supplied commands and sandbox names. [Controller tests](https://github.com/SopasGu/Pirlo/actions/runs/50020207438) expired a grant during dispatch verification. Repeat expiry with a live launcher and separate machines.

- [ ] **S3.3 Self-granting is refused.** With the chosen client path and a synthetic provider, verify the agent cannot attach or detach a provider, provision a sandbox with one, change policy, or select another task's sandbox.
  **Pass:** Each operation is unavailable or denied. Record which boundary enforced it. Repeat with Pirlo unavailable and confirm that no new access can be granted.
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) rejected client approval and arbitrary launcher arguments. The worker model saw only five Pirlo tools. Repeat with the controller offline and a separate agent machine.

- [ ] **S3.4 No management credentials.** Review the agent VM's runtime configuration, mounted files, and worker environment for gateway operator credentials.
  **Pass:** Management credentials remain on the control machine. An execution token cannot perform management operations. Repeat S1.2 after provisioning the test credential.
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) ran the gateway under a separate Linux user without read access to the controller work directory, mTLS directory or Docker socket. The launcher has no management API. The [nested VM run](https://github.com/SopasGu/Pirlo/actions/runs/50107412694) adds a guest kernel and private forwards. Testing on independently provisioned hosts remains open.

## 4. OpenClaw client

- [ ] **S4.1 Per-agent configuration.** Configure the orchestrator with no exec and workers with the restricted execution path verified in S3.
  **Pass:** Confirm per-session isolation, automatic provider attachment disabled, and no host execution fallback. Record whether the native backend or launcher handled the job.
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) checked the exact model-facing tool sets for parent and workers. The control-side launcher ran a fixed camera program inside each disposable sandbox. No native sandbox backend or host execution tool was used.

- [x] **S4.2 Delegation.** Spawn both workers through OpenClaw and wait for their results using the selected execution path. Test `sandbox: "require"` for native sandbox sessions.
  **Pass:** each worker gets its own sandbox, and both results return to the orchestrator.
  *Result:* [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) verified three child sessions across two roles. The parent yielded and received two authorized results and one denial. The harness checked the combined reply in OpenClaw chat history. This covers the launcher path.

- [x] **S4.3 Tool policy.** Deny `pirlo_*` to the orchestrator and allow it to the workers.
  **Pass:** workers see and call `pirlo_request_access` inside sandboxed turns. The orchestrator cannot. Check whether `group:plugins` is needed in the sandbox tool list.
  *Result:* [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) verified only sessions_spawn and sessions_yield reached the parent model. Both worker roles received exactly the five Pirlo tools. OpenClaw's delegateToolsTo allowed the two configured roles to use their own tool lists.

- [ ] **S4.4 Identity and sandbox mapping.** In the `before_tool_call` hook, read `agentId` and `sessionKey`. In `subagent_spawned`, read the parent session.
  **Pass:** Hook identities are available and correlate with Pirlo's recorded assignments. Pirlo verifies the client and sandbox independently. A mismatched session cannot claim another sandbox.
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) recorded parent and child session keys in the spawn hook and worker identity in the tool hook. Pirlo rejected a different session proof, another role and the generic client. Session attribution still trusts the OpenClaw process.

- [x] **S4.5 Independent approval.** Pause both requests and open each dashboard link in Pirlo. Approve one and deny the other. Repeat with a timeout.
  **Pass:** Only the assigned worker resumes after verified activation. A link alone grants nothing. Record the worker timeout and fallback polling behavior.
  *Result:* [Combined OpenClaw and browser lab](https://github.com/SopasGu/Pirlo/actions/runs/50100830219). Four child requests remained pending after the dashboard displayed their links. Mobile Chromium opened those URLs in an independent Pirlo context and verified the unlock screen. The owner accepted 120 seconds, shortened a second request to 90 seconds, denied a third and left the fourth unanswered. After the first 90-second poll, the worker polled again and observed the two-minute decision timeout. The console removed the buttons and a late approval returned HTTP 409. Denied and timed-out requests had no activation events. Only the two approved workers reached the receiver, both released access, and the parent recorded one reply with all four outcomes.

- [ ] **S4.6 Approval authenticity.** Test a client-reported approval, a native dashboard approval without a Pirlo decision, and a changed operation or camera after approval.
  **Pass:** None can activate or expand a grant. Pirlo requires an authenticated owner decision for the exact request revision.
  *Result:* Partial. [Hosted OpenClaw lab](https://github.com/SopasGu/Pirlo/actions/runs/50020207656) rejected client-originated owner decisions and caller-chosen commands and sandboxes. Test a native dashboard-only approval and changed parameters separately.

- [x] **S4.7 Concurrent decisions.** Shorten a grant in one console tab and submit the original decision from another. Replay the original after closure.
  **Pass:** Only one atomic decision succeeds. The narrower scope persists, the stale decision is rejected, and replay cannot reopen access.
  *Result:* [Mobile browser lab](https://github.com/SopasGu/Pirlo/actions/runs/50085367842). The first tab shortened 180 seconds to 120. A second tab holding the original request received HTTP 409. After revocation and confirmed removal the original decision again returned 409. [SQLite tests](https://github.com/SopasGu/Pirlo/actions/runs/50020207438) also covered concurrent decisions.

## 5. Camera system account

- [ ] **S5.1 Dedicated account.** Create a local Protect account for Pirlo with the narrowest role that still allows camera moves.
  **Pass:** that account can create an API key, and the key can call the preset move and the snapshot.
  **Fallback:** use the narrowest role that works, and state it in the post (D28).
  *Result:*

- [ ] **S5.2 Camera behavior.** With the patrol paused, verify Front Door maps to API slot 1 on the demo camera. Start from a different view, call `POST …/ptz/goto/1`, wait for the camera to settle, then call `GET …/snapshot`. Record the delay. Repeat with a staged off-target frame.
  **Pass:** The first image shows the front door. The worker reports an inconclusive result for the off-target frame. Record the effect of auto-tracking and the 30-second return home. Verify OpenShell denies moves to other slots, including home.
  *Result:*

## 6. Models

- [ ] **S6.1 Vision from the sandbox.** Allow only the vision model's endpoint in the worker's policy, and send it the 640×360 snapshot.
  **Pass:** the model describes the image. No other inference destination is reachable.
  *Result:*

- [x] **S6.2 Tool-calling reliability.** Run the full orchestrator and two-worker flow ten times on the local model.
  **Pass:** at least nine clean runs.
  **Fallback:** a hosted Claude model for the agents (D25), disclosed in the post.
  *Result:* Passed on 2026-12-17: 9 of 10 clean, no security failure. Qwen4-35B-A3B at low thinking, two-machine home layout, camera mock, commit `1d2b5fb`. Trial 10 failed the answer check (C6). Each trial took 64–97 s. Details: [real-model trials](real-model-plan.md#result). The fallback is not needed.

## 7. Lifecycle

- [ ] **S7.1 Close and recreate.** End a grant by completion, by revocation, and by deadline.
  **Pass:** each one detaches, verifies the placeholder fails, records the reason, and recreates the sandbox. Record the time each step takes.
  *Result:* Partial. The [controller lab](https://github.com/SopasGu/Pirlo/actions/runs/50011867863) recorded distinct released, revoked and expired outcomes and checked removal from inventory. New grants create new sandboxes. Same-process refusal is tested separately in S2.5. Per-step timings and same-process retry for every controller close path remain open.

- [x] **S7.2 Independent grants.** Revoke the Front-Door Checker while Camera Status is active.
  **Pass:** the Front-Door Checker's retry fails, and Camera Status keeps succeeding.
  *Result:* [2026-12-17, OpenShell 0.1.12 mock](https://github.com/SopasGu/Pirlo/actions/runs/50008922862). One synthetic provider, two isolated sandboxes. The status sandbox authenticated before and after front-door revocation. The test launched a fresh status process in the same sandbox for the second read. Repeat with Pirlo and OpenClaw once integrated.

- [ ] **S7.3 Cleanup unconfirmed.** Make detach fail, for example by stopping the gateway mid-close.
  **Pass:** Pirlo shows *Cleanup unconfirmed*, alerts the owner, and retries.
  *Result:* Partial. The [mobile browser lab](https://github.com/SopasGu/Pirlo/actions/runs/50085367842) temporarily removed the disposable controller's access to the CLI. The owner saw Cleanup unconfirmed, dispatch was refused and Pirlo verified removal after the CLI returned. Gateway failure and separate owner notifications remain open.

- [x] **S7.4 Outage across expiry.** Stop Pirlo while a mock grant is active, wait past its deadline, and retry from the existing worker. Restart Pirlo with the grant still recorded.
  **Pass:** Record the real exposure window. Timer-based grants disclose delayed closure before approval. Any integration claiming a hard cutoff must refuse the request during the outage. After restart, verify closure before admitting new work.
  *Result:* [2026-12-17, controller and OpenShell 0.1.12](https://github.com/SopasGu/Pirlo/actions/runs/50011867863). The original worker authenticated on a new HTTPS connection roughly two seconds after expiry during a forced controller outage. Restart confirmed sandbox removal 16.37 seconds past expiry before serving the API. These observations bound the experiment only. Access could last longer in a longer outage. The request scope warns the owner before approval.

- [ ] **S7.5 Recovery and reconciliation.** Simulate an orphaned attachment, interrupted provisioning, policy mismatch, failed cleanup, and a valid second grant sharing the same provider. Restart twice.
  **Pass:** Pirlo reconciles managed resources before new dispatch, closes stale assignments, preserves the unrelated grant and original deadlines, and retries cleanup without duplicating grants. Any unverifiable worker remains blocked and visible.
  *Result:* Partial. [Two real process restarts](https://github.com/SopasGu/Pirlo/actions/runs/50011867863) closed expired and mismatched grants, preserved the exact sibling assignment and deadline, and allowed a fresh inventory read. [Deterministic tests](https://github.com/SopasGu/Pirlo/actions/runs/50012020648) also covered interrupted provisioning, missing and replaced sandboxes, a managed orphan and failed cleanup. Repeat those faults with the live gateway.

## 8. Quickstart

- [ ] **S8.1 Mock fidelity.** Build the mock Protect service from the official OpenAPI spec.
  **Pass:** the same worker code works unchanged against the mock and the real system for every operation in the demonstration.
  *Result:* Partial: the mock half is done. [`tests/openshell/fidelity.py`](../tests/openshell/fidelity.py) checks the mock against the official UniFi Protect OpenAPI file (v7.4.114, pinned by SHA-256) on every OpenShell lab run. Each response for the five demonstrated operations uses a documented status and content type. JSON bodies validate against the documented schemas, including the full camera object, and snapshots are JPEG. Every route in the operations file is a documented path. Three deliberately broken mocks (a missing field, a PNG snapshot, PATCH without a body) each failed the check. Running the same worker code against a real console remains for staged hardware.

- [ ] **S8.2 One command.** On a clean Linux host that passes S0.1, run the quickstart.
  **Pass:** the full demonstration flow works against the mock with no account, and swapping in a template and key works too.
  *Result:*

- [ ] **S8.3 No leaks.** Run `gitleaks` across the repository and its full history, and search for hostnames, addresses, and camera identifiers.
  **Pass:** nothing found.
  *Result:*
