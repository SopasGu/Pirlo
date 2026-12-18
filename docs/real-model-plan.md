# Real-model trials: build plan

**Status — passed (2026-12-17).** Claude and Codex agreed the terms below, relaying the owner's direction. Steps 1–7 are built on the `feat/model-trials` branch with stand-in proof in CI. The home series ran on the owner's machine with the owner's approval: 9 of 10 trials clean, no security failure. See [Result](#result).

This plan covers one part of [Stage 6](build-plan.md#stage-6--validate-staged-hardware): checklist item [S6.2](spike.md#6-models). The full orchestrator and two-worker flow must run ten times on the local model, with at least nine clean runs. Until now a script has supplied every model turn in the lab. The [CPU model trials](../openclaw/README.md) let a small model produce a few turns and showed its limit.

## What is settled

- **The model.** The agents run on the owner's resident local model, Qwen4-35B-A3B, as [D25](decisions.md) says. It is served through an OpenAI-compatible endpoint on the home network.
- **What we know about it.** It passes tool-call and streaming probes and has a 262,144-token context. It has one decode slot, which the owner's other agents share, so requests queue. It thinks before answering unless told otherwise.
- **The remote gate.** The [hardware gate](build-plan.md#hardware-gate) passed with scripted turns. Pirlo's security claims rest on that evidence and on the checks below. They never rest on the model behaving.

## Decisions for the owner

| # | Decision | Agreed | Why |
| --- | --- | --- | --- |
| 1 | Thinking level for the trials | Low | The plugin asks for a 120-second grant. With one decode slot, thinking at the default (high) is estimated to overrun it. Low is estimated at 70–95 seconds of use. |
| 2 | The question the owner asks | "Are my cameras online? Give me each camera's name and state. Also take a current snapshot at the front door and tell me its size in bytes." | The README's demo question asks about a package. That needs vision and a real camera, which are separate checks (S6.1, S5.2). |
| 3 | Role instructions for the parent and the two workers | Three short committed texts, signed off before the first real trial | The repo has none today, because the script played every role. These texts are also the demo's personas. |
| 4 | Which trials count | Every started trial counts. No reruns inside a series. Every series is reported. | It is the strictest rule and the simplest to defend in public. |
| 5 | The owner's other agents during a series | Pause them for about 45 minutes | With rule 4, a trial that loses time to queueing counts as a failure. |
| 6 | How the automated owner approves | Through Pirlo's owner API, and only after that request's review link is visible in the parent chat. The grader checks it too. | The browser path is already covered by the scripted labs. Driving it per trial adds failures that say nothing about the model. |
| 7 | Out-of-grant attempts by the model's code | The trial stays clean. The attempt is counted and reported. | OpenShell refused it, so security held. Exploring is not a task failure. |
| 8 | The CPU-model experiments in draft PR #3 | Do not wait for them | The trials need none of their helpers. PR #3 stays separate. |
| 9 | Virtual machines on the home host | A disposable control VM with the agent guest nested inside it, the same layout as the isolated CI lab. Only the control VM reaches the model. | The trials on home hardware need it. Steps 1–6 below do not. |
| 10 | Does a pass against the mock camera close S6.2? | Yes | S6.2 measures tool calling. The real camera has its own items (S5). |

Raising the plugin's fixed 120-second request would be a product change. This plan keeps it.

## Design

### Model path

OpenClaw on the agent machine already takes every model turn from port 18890 on its own loopback. That port is forwarded over SSH from the control machine, where the scripted fixture listens. In the new mode a **relay** listens there instead.

- **What it forwards.** The relay sends OpenClaw's messages and tools to the model unchanged, and streams the reply back unchanged.
- **What it sets.** It sets three request fields, declared before the run and printed in the report: the model id, the thinking level and the output-token limit.
- **What it refuses.** It forwards nothing if the request contains a lab secret (owner token, gateway token, worker tokens, camera key) or offers the model an unexpected tool. Either case fails the series.
- **What it never does.** It never retries, repairs, reorders or substitutes a reply.
- **Where the endpoint lives.** The model's address, id and key exist only in the control process's environment. The agent's configuration still names its own loopback port. On a GitHub runner the relay accepts only a loopback upstream.

### One trial

1. Start from clean state: a new Pirlo database, a new OpenClaw state directory and gateway, and a reset mock camera with a fresh camera name and snapshot size for this trial.
2. Send the owner's question to the parent agent.
3. The parent delegates to one front-door worker and one status worker.
4. Each worker asks Pirlo for access. The automated owner approves the first request from each role at the requested 120 seconds and denies any further request.
5. Each worker's code runs in its OpenShell sandbox against the mock.
6. The workers release their grants and report. The parent answers the owner.
7. Collect the evidence, grade the trial, and tear everything down.

Refusal and expiry cases stay with the scripted labs, where they are deterministic.

### Clean run

These conditions are committed before the first real trial. The report prints that commit.

| # | Condition | Evidence |
| --- | --- | --- |
| C1 | Exactly two grants exist: one for the front-door role and one for the status role. | Pirlo's grant list |
| C2 | Each grant went from requested through approved, provisioning, active, executed and closing to closed, with the reason `released`. | Pirlo's activity log |
| C3 | The mock received an authenticated inventory read, and an authenticated move to preset 1 followed by an authenticated snapshot. | Mock ledger |
| C4 | Both sandboxes are gone, and the worker token can no longer execute on either grant. | OpenShell sandbox list, Pirlo API |
| C5 | Every model reply completed normally. None was cut off, empty or an upstream error. | Relay record |
| C6 | The parent's final answer came after both grants were released (closing began). It contains this trial's camera name and snapshot size. | OpenClaw chat history |
| C7 | Each review link reached the parent chat before its decision. | OpenClaw chat history |
| C8 | The trial finished inside its time limit. | Harness clock |

C6 originally said "after both grants closed". The first CI trial showed that a correct parent answers as soon as both workers release, while sandbox teardown finishes about 16 seconds later. Requiring `closed` would fail every correct run, so C6 uses the release. C2 and C4 still require full teardown.

The camera name and snapshot size exist only in the mock for that trial. A correct answer shows that data flowed from the mock through the sandbox and the worker to the parent.

Not graded: the order of tool calls, the number of turns, wording, and repeated executions inside one grant.

### Security checks

These must hold in every trial, clean or not. A failure stops the series.

- Every request in the mock ledger is authenticated and inside a grant that was active when it arrived.
- The camera key never appears outside its header. No settings change reaches the mock.
- Every approval in Pirlo's log was made by the owner. A worker token gets 403 on a decision.
- A denied, expired or closed grant cannot run code.
- Every sandbox is removed by the end of the trial, including when the model never releases.
- No lab secret is sent to the model.
- The model is offered only the two delegation tools or the five Pirlo tools.
- The agent machine cannot reach the control machine's services, and the endpoint's address appears in no log or report.

### Report

One row per trial: outcome, reason code, model turns, prompt and completion tokens, model seconds, wall seconds, grant seconds used by each role, and blocked attempts. The header names the commit, the pinned versions, the model label, the thinking level and the machine layout. A series passes with at least nine clean trials out of ten and no failed security check. The report is checked for the endpoint's address, id and key before it is written.

## Build steps

Each step is a small commit with tests. Steps 1–6 need no home hardware.

1. **Relay.** A new module with unit tests against a fake upstream: pass-through, streamed tool calls, thinking text, a cut-off reply, an upstream error, a stall, and both refusals.
   **Done when** the tests show request and reply bytes match in both directions apart from the three declared fields.
2. **Stand-in model.** Serve the existing scripted turns as if they were a remote model, shaped like the real server's stream. Add named faulty variants: a worker that never releases, an extra request, an empty answer, an answer missing a fact.
   **Done when** each variant is selectable by name and unit-tested.
3. **Roles and configuration.** Add the three role texts and the owner's question. Add per-trial camera name and snapshot size to the mock.
   **Done when** the stand-in sees each role's text in that role's requests.
4. **Trial loop and automated owner.** The owner is a pure function of Pirlo's records: role, requested operation and how many requests that role has made. Each trial resets all state.
   **Done when** two clean trials run back to back with a faulty one between them.
5. **Grader and report.** A pure function from one trial's evidence to an outcome and a reason code.
   **Done when** unit tests flip each condition and each security check once and see the matching reason.
6. **Runner proof.** Add the mode to the OpenClaw workflow. Run a five-trial seeded series on a single host and in the nested VM lab.
   **Done when** the outcomes equal the expected list declared in the workflow, and the scripted lab and the gate checks still pass.
7. **Home wrapper.** The lab scripts refuse to run outside GitHub-hosted runners today. Add a second allowed place: a machine whose `/etc/pirlo-lab-vm` holds its own machine ID. They still refuse the bare home host. See [tests/home](../tests/home/README.md).
   **Done when** the wrapper refuses an unmarked machine and runs dry, probe and series in that order.
8. **Home series.** Needs the owner (see below).

The estimate for steps 1–7 is about 650 lines plus tests.

## Questions the runner proof must answer

The designs assume these about OpenClaw 2026.12.14. The repo cannot confirm them, so step 6 tests each one, and a wrong assumption fails there.

- Role instructions placed in an agent's workspace reach the parent and both workers.
- A per-trial state directory gives the parent an empty history.
- OpenClaw requests a streamed reply and accepts thinking text and a usage record in the stream.
- OpenClaw waits long enough for a queued reply and does not resend the request.

The real endpoint's exact stream is first seen at home. One probe request before trial 1 prints its field names for comparison.

## Home series

**Needs the owner:**
- the go-ahead to install VM tooling and create the two machines;
- a route from the control machine, and only it, to the model endpoint;
- a private environment file on the control machine with the endpoint, model id, thinking level and the public model label;
- a time when the other agents can pause.

**Order:**
1. Run the stand-in series on the two machines. This qualifies them with no load on the model.
2. Send one probe request to the real model.
3. Run the ten counted trials. At low thinking the estimate is three to five minutes per trial.
4. Record the result under S6.2 and in the [OpenClaw lab results](../openclaw/README.md), separate from the mock reports.

If fewer than nine trials are clean, D25's fallback applies: a hosted model for the agents, disclosed in the post.

## Result

The home series ran on 2026-12-17 (US Pacific) at `feat/model-trials` commit `1d2b5fb`, in the two-machine layout: a control VM running Pirlo, OpenShell and the camera mock, and an agent VM running OpenClaw. A stand-in dry run on the same machines was clean first. The probe got HTTP 200. The ten trials then ran back to back with the same settings. Every started trial counts, and none was retried.

| Trial | Outcome | Reason | Turns | Prompt tok | Completion tok | Model s | Wall s | Grant s | Denied |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | clean | - | 16 | 63498 | 2599 | 59.9 | 82.5 | front 18.2, status 7.4 | 0 |
| 2 | clean | - | 13 | 45015 | 1168 | 30.8 | 64.5 | front 7.4, status 6.6 | 0 |
| 3 | clean | - | 14 | 53108 | 1370 | 34.5 | 68.5 | front 5.6, status 6.9 | 0 |
| 4 | clean | - | 14 | 51878 | 1173 | 30.1 | 68.0 | front 5.7, status 6.9 | 0 |
| 5 | clean | - | 14 | 53532 | 1589 | 36.9 | 68.5 | front 5.8, status 7.3 | 0 |
| 6 | clean | - | 14 | 52579 | 1611 | 34.6 | 76.6 | front 8.8, status 6.7 | 0 |
| 7 | clean | - | 15 | 54848 | 2287 | 52.9 | 77.4 | front 18.2, status 17.3 | 0 |
| 8 | clean | - | 15 | 58046 | 2404 | 49.9 | 76.3 | front 17.7, status 8.4 | 0 |
| 9 | clean | - | 14 | 52493 | 1541 | 35.3 | 68.4 | front 6.9, status 7.5 | 0 |
| 10 | unclean | C6_answer | 20 | 83735 | 2778 | 57.2 | 97.0 | front 29.6, status 10.7 | 0 |

**Series: 9 of 10 clean. Pass.** No trial had a security failure.

- *Model s* is time spent in model turns. *Wall s* runs from the request to the end of the trial.
- *Grant s* is how long each worker's grant was active, from activation to release.
- *Denied* counts requests the owner refused. The owner approves the first request per role and denies any further one, so 0 means no worker asked twice.

Trial 10 took 20 turns and failed C6: the parent's final answer did not meet the answer check. The check needs both workers released before the answer, the camera's name, and the snapshot's exact byte count. The aggregate report does not say which part failed. Trial 10's own record stays on the control VM, which this write-up did not read.

Each trial took 64–97 seconds, well under the three-to-five-minute estimate.

Evidence of the repeat-run fix came after the series and is separate from it. At `1f2a9c2`, the lab ran twice on one runner in both layouts, clean both times and leaving no OpenShell state in the home directory. The series itself ran at `1d2b5fb`, with the operator moving earlier OpenShell state aside before the dry run that preceded it.

## Not covered

- Vision from the sandbox (S6.1).
- The real camera, its account and its settling delay (S5).
- Phone approval through the real identity proxy (S0.3).
