# Remote-first build and test plan

**Status — hardware gate passed remotely (2026-12-18).** [Run 50196927555](https://github.com/SopasGu/Pirlo/actions/runs/50196927555) ran the full OpenClaw lab and the [gate checks](../tests/two_runner/README.md#hardware-gate-checks) across two GitHub-hosted runners joined only by a dedicated tailnet. Stage 6 on home hardware is next. The GitHub Actions lab exercises the [controller API](../controller/README.md), [OpenClaw delegation](../openclaw/README.md) and [mobile console](../console/README.md) together. The [isolated lab](../tests/vm/README.md) runs the agent in a restricted nested KVM guest. Separate workflows cover the controller and browser recovery cases. The [checklist](spike.md) tracks remaining acceptance work. Keep dependencies, test credentials and services in disposable remote environments until the [hardware gate](#hardware-gate) passes.

The [decision log](decisions.md) describes the intended design. The [spike checklist](spike.md) holds individual tests, fallbacks, and result fields. The stages below define the order of work and the evidence needed to advance. A passed mock test establishes behavior only for the components that actually ran.

## Choose the test environment

| Environment | Work to run there | What it can establish |
| --- | --- | --- |
| GitHub Actions on `ubuntu-24.04` | First runtime probe, repeatable builds, unit tests, mock integration, browser tests | Reproducibility on a clean runner. Count OpenShell coverage only when a real sandbox passes the probe. |
| Codex Cloud task VM | Interactive development, inspecting failures, running the mock and previewing the console | A candidate for the same single-host probe. Record the actual environment and result separately from Actions. |
| Two disposable remote Linux VMs | OpenClaw on `pirlo-agent`, Pirlo and OpenShell on `pirlo-control`, mock services behind the control-side boundary | Independent machine identities, restricted connectivity, and end-to-end enforcement |
| Isolated local VMs | Final acceptance against a staged PTZ camera and local inference | Hardware behavior, certificate trust, timing, and model reliability |

### Can Codex Cloud host the lab?

Each current Codex Cloud task runs in a VM. Start with **one task** using the private repository and synthetic fixtures. A second task is a candidate for the other role only if both VMs can run concurrently, authenticate independently, and communicate over a controlled private path. Verify that the agent can reach the Pirlo client interface and cannot reach the mock directly or administer the gateway. Keep operator credentials out of the agent environment, including shared environment setup and secrets.

The official guide describes task VMs, private HTTP previews, and Tailscale connectivity. A console preview demonstrates the UI. It cannot establish the two-machine trust boundary. The guide does not guarantee the kernel features, Docker permissions, or private peer connectivity required here. Use a dedicated test network if available. No access to the home tailnet is needed for remote work. [OpenAI Cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)

If the hosted runtime fails qualification, keep the portable tests there and run enforcement on disposable Linux VMs with a private network. An initial CPU-only sizing estimate is 4 vCPUs, 8 GiB RAM and 40 GiB disk for control, with 2 vCPUs, 4 GiB RAM and 25 GiB disk for the agent. Measure usage before resizing. The scripted model avoids a GPU dependency.

## Stage 0 — Qualify a clean host

Start with a manually triggered GitHub Actions job. Repeat the same probe in Codex Cloud when choosing an interactive lab. Run directly on the VM so an extra job container cannot obscure which kernel or Docker daemon the probe exercised.

1. Record the commit, host architecture, kernel, Docker server version, available disk and memory, and pinned OpenShell CLI, gateway, and image versions. Check registry access and the Docker socket.
2. Start a scratch gateway and create a real sandbox. Let OpenShell run its native checks for Landlock, seccomp, and task-memory access. Compare against the [support matrix for the selected release](https://docs.nvidia.com/openshell/latest/about/support-matrix).
3. Use a test receiver with two routes. Prove both work from a trusted control client. From the sandbox, allow one route and deny the other. Match the successful request and policy denial with the receiver's independent request counts.
4. Remove scratch resources even on failure. Keep a redacted report. Distinguish infrastructure failures from enforcement failures and skipped tests. A network timeout or failed image pull proves no policy decision.

**Advance when** a real sandbox completes an allowed operation, OpenShell explicitly denies the forbidden request, and the receiver observes only the allowed sandbox call. If a host fails, move the probe to another host. Preserve the required enforcement settings.

## Stage 1 — Prove the credential boundary

Build the small Protect simulator first. Give it a generated key, test TLS certificate, mutable PTZ position, different staged images per preset, movement delay, an offline state, authentication errors, and a request ledger. Model the Protect API paths relative to the integration base URL.

| Mock operation | Expected behavior |
| --- | --- |
| `GET /v1/cameras` and `GET /v1/cameras/{id}` | Return inventory and individual details so the policies can distinguish them. |
| `POST /v1/cameras/{id}/ptz/goto/{slot}` | Move to the requested preset after a delay. Include a second valid preset for the denied case. |
| `GET /v1/cameras/{id}/snapshot` | Return the image for the current view, including a possible off-target frame. |
| `PATCH /v1/cameras/{id}` | Change a mock camera name so a failed denial is observable. |

Use real OpenShell and a minimal test driver before building the controller. Give two isolated workers the same synthetic provider. Permit the front-door worker to move to slot 1 and read snapshots. Permit the status worker to list cameras. Verify header substitution, TLS inspection, the composed policy, and denial of cross-use and settings changes. Validate that neither worker can retrieve the real key or expand its authority.

**Advance when** revocation breaks the previously successful request from the same process, including an existing connection, while the other worker still succeeds. Record propagation time and any adapter required. Cover S3, S1, S2, and the mock portion of S8.1.

## Stage 2 — Build the controller

Implement the TypeScript grant controller, SQLite grant records, and append-only activity history. Bind each approval to an immutable request revision and the assigned sandbox. Gate dispatch on the applied effective policy. Use a controllable clock for expiration tests and a real process restart for recovery tests.

**Advance when** concurrent decisions produce one outcome, denied and timed-out requests never activate, partial activation enters cleanup, and restart reconciliation preserves unrelated grants without extending deadlines. Exercise S7 with the mock. Record the observed exposure window during an outage.

## Stage 3 — Integrate OpenClaw

Use a fresh OpenClaw instance and the [Pirlo tools](../README.md#openclaw-is-the-first-client). Drive the real orchestrator and workers with scripted model responses first. The script supplies model responses only. OpenClaw must delegate, correlate sessions, pause, resume, and combine results. Use a test owner session for the independent Pirlo decision. The [launcher integration](../openclaw/README.md) adds an explicit fifth tool for execution so that polling status never moves a camera.

**Advance when** two workers complete the staged task through separate grants, a client-reported approval fails, and a denied worker cannot reuse the other's assignment. Run S4 and repeat with a real model using synthetic data before hardware acceptance.

## Stage 4 — Build and exercise the console

The [browser lab](https://github.com/SopasGu/Pirlo/actions/runs/50085367842) covered Chromium and WebKit navigation, then used mobile Chromium against the controller and real OpenShell. It exercised a direct grant link, owner and client tokens, a stale second tab, denial, narrowing, revocation, failed cleanup and recovery. The [combined lab](https://github.com/SopasGu/Pirlo/actions/runs/50100830219) also opens links from the OpenClaw dashboard in a separate Chromium context. The owner approves a request at its original duration, shortens another, denies one and leaves one unanswered. Owner identity over the tailnet remains untested.

Build the vault, agents, approvals, active grants, and activity views. Use Playwright to follow the dashboard link, authenticate as the owner, narrow one request, deny another, and revoke a running grant. Include stale tabs, missing owner identity, and failed cleanup.

**Advance when** the browser shows the same scope and state as the controller, distinguishes scheduled closure from verified revocation, and displays evidence for both agents without exposing secrets or images in logs.

## Stage 5 — Run the remote acceptance suite

The [first isolated run](https://github.com/SopasGu/Pirlo/actions/runs/50106901977) verified distinct kernels, a restricted guest, independent browser decisions, fixed worker execution and cleanup. The control VM owns the nested guest. The owner proxy uses test certificates. Recreate the lab from pinned versions on two independently provisioned remote machines. Run the full OpenClaw conversation with the mock camera and exercise the failure cases in S1–S4 and S7. Include a real-model run with staged input and keep scripted runs for deterministic regressions.

Correlate three independent records by run, grant, worker, and operation. Pirlo records the approved scope. OpenShell records the enforcement decision. The mock records what arrived and whether authentication succeeded. Use redacted route names and counts. Exclude raw keys, placeholders, headers, image bodies, and environment dumps from artifacts.

### Hardware gate

Move to home hardware only after a clean remote run demonstrates all of the following.

- [x] Two independently isolated machines pass the connectivity and management checks. The agent cannot approve, attach, export credentials, or directly reach the mock.
  *Result:* Two runners with distinct boot IDs, OpenClaw as `claw` without sudo. The agent reached only Pirlo's worker API over the tailnet; the OpenShell gateway, mock, owner proxy and SSH on control did not answer. Real and forged worker requests could not approve, revoke, read the owner view or cross into the other worker's grant. A canary-backed scan found no copy of the key on the agent.
- [x] Both workers complete their allowed operations. Cross-use, another preset, and a settings change are explicitly denied. The mock confirms no forbidden operation arrived.
  *Result:* Each worker's own code got 403 for the settings change, the other preset and the other worker's routes, and succeeded on its own. The mock received only authorized routes.
- [x] Revoking one grant invalidates the old placeholder while the other grant remains usable.
  *Result:* After revocation the front grant's sandbox, and its placeholder with it, was removed and the agent's next execution was refused. The status grant kept working. Same-process refusal of a stale placeholder was shown on one host in S7.2.
- [x] Partial activation, outage, restart, and failed cleanup produce the documented state and recovery behavior.
  *Result:* A crash mid-provisioning closed the grant as `interrupted` after restart. An outage past the deadline closed it as `expired` on restart, and nothing ran meanwhile. A restart kept a valid grant unchanged. With OpenShell's CLI unavailable, revocation showed `cleanup_unconfirmed` to owner and agent, and Pirlo retried until removal was confirmed.
- [x] Browser and OpenClaw results agree with the three evidence sources. The run report names versions, skipped checks, failure reasons, and remaining hardware-only questions.
  *Result:* For both workers, Pirlo's approved routes, OpenShell's `ALLOWED`/`DENIED` decision log, the mock's authenticated ledger and the agent's own output agreed route by route. The run summary lists versions and the open hardware questions. Model turns were scripted; the real-model run is part of Stage 6.

## Stage 6 — Validate staged hardware

Use the isolated two-VM demo layout in D6. Keep existing automation and production agent configuration separate. Repeat S0 for the target hosts and verify owner identity with S0.3. Use a dedicated Protect account and staged views. Repeat the relevant S2 checks, confirm the preset mapping and settling delay, and verify an off-target frame yields an inconclusive result. Run S5 and S6, including ten real-model trials with at least nine clean completions. The [real-model trial plan](real-model-plan.md) covers S6.2. Record actual results separately from the mock report.

## Stage 7 — Package the demonstration

Turn the tested fixtures into the proposed `./pirlo demo` quickstart. On a fresh qualified host, generate disposable credentials, start the services, run the verification suite, show the console, and provide teardown. Reuse the same checks for a proposed **Verify isolation** view. Show pass, fail, and skipped outcomes with evidence. Label the single-host demo separately from the two-machine acceptance run.

**Release gate** — Complete S8 on a clean host, compare mock and staged behavior, review artifacts and history for secrets and private identifiers, and record the staged demo. Destroy disposable resources and revoke temporary access after testing.

## Automation schedule

| Trigger | Checks |
| --- | --- |
| Every push | Type checks, lint, unit tests, secret scanning |
| Pull request | Controller integration, simulated Protect, scripted OpenClaw, browser flows |
| Manual run and integration milestones | Runtime qualification, real OpenShell enforcement, two-machine acceptance, real-model trials |
| Release candidate | Staged hardware acceptance and clean-host quickstart |

Start with manual runtime qualification before scheduling heavier jobs. Private-repository runs consume the account's included GitHub Actions usage. [GitHub runner specifications and billing](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
