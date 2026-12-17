# OpenClaw lab

This lab drives pinned OpenClaw 2026.12.14 with Pirlo and OpenShell 0.1.12 against a synthetic Protect mock. It uses generated test keys and never production keys. Playwright acts as the owner in mobile Chromium. This run exercises the mock camera only. It cannot clear the hardware gate.

## Modes

By default the fixture in [drive.py](drive.py) scripts every model turn, including the Python each approved worker runs. The `model` input keeps that script and replaces one step. The approved front worker’s five Python calls come from a single generation by Qwen2.5-Coder-1.5B-Instruct Q4_K_M on the runner CPU. With `choices=disabled`, which is the default, both of these modes behave as before. Tool selection stays scripted, so they make no claim that a live model chose tools.

The `choices` input adds three opt-in variants.

- `check` runs only [choice_check.py](choice_check.py) on a runner with the model and nothing else. There is no OpenClaw, no tool, no grant, no credential and no camera. Qwen sees each of the seven fixed observations once and the job passes only if all seven choices match.
- `front` turns on `model` and lets Qwen choose the next action on every turn of both front worker sessions. The owner approves one front request and denies the other. One status request is approved and the other times out.
- `front-timeout` is the same except that one front request times out and one status request is denied.

In both front variants [front_session.py](front_session.py) checks the real plugin replies and reduces them to one of seven fixed observations. Qwen then picks one of eight labels through [worker_choice.py](worker_choice.py). The same grammar allows all eight labels on every turn. The fixture compares the choice with the expected action before anything is dispatched. The fixture makes one inference per decision and rejects a wrong, malformed or late choice without substituting a scripted answer. A successful run has eight decisions and one code generation. Both front sessions discover capabilities and request access. One selects execution, release and a final report. The other reports a denial or timeout. The parent and the status workers stay scripted.

The `isolated` input, on by default, runs OpenClaw in a nested KVM guest and exercises a simulated trusted proxy identity with a test certificate. With it off, OpenClaw runs under a separate local account and the owner uses a token. The `check` variant ignores `isolated` and `model`.

## Code generation boundary

For code generation, the model sees only a short fixed task and an endpoint map. Its reply is parsed by [code_turn.py](code_turn.py) and never run on the host. A [llama.cpp grammar](code_turn.py) fixes the response shape to five Python calls. It supplies no HTTP methods, camera paths, ordering or responses. The model chooses those methods and paths from the task. The validator accepts only literal `probe` calls, one per mock request, with the approved preset move before the snapshot. This checks the order of calls and cannot establish where a physical camera was pointing. The harness appends those lines unchanged to a fixed runner, and OpenShell enforces the grant inside the sandbox. The lab then checks three denials, the move and a JPEG snapshot, along with the receiver ledger, the grant lifecycle and the parent reply.

A malformed, incomplete, misordered, slow or unreachable reply ends the run as inconclusive with only reason names and counts. Nothing is filled in. Logs carry a code hash, timing and token counts, never model text.

## What is measured

For each role and phase the summary reports the UTF-8 bytes of the messages and tool schemas OpenClaw sent, the fixture's handling time, owner wait and tool wait. Owner wait spans the blocking request call, so it covers the decision and the sandbox start.

The scripted baseline [run 50156203882](https://github.com/SopasGu/Pirlo/actions/runs/50156203882) measured the front worker before execute at 7938 message bytes and 1948 schema bytes, after 30.81 s of owner wait and sandbox start. The status worker measured 7811 bytes, 1948 bytes and 31.77 s.

## What the live turn proves

The [initial token run](https://github.com/SopasGu/Pirlo/actions/runs/50157069338) generated five calls in 9.15 seconds. The [initial VM run](https://github.com/SopasGu/Pirlo/actions/runs/50157268792) produced only one usable call. It failed as inconclusive before executing the incomplete program. That result prompted the format constraint above. There is no fallback to scripted calls in model mode.

With the format constraint, the [token rerun](https://github.com/SopasGu/Pirlo/actions/runs/50159763865) generated all five calls in 6.74 seconds and the [nested VM rerun](https://github.com/SopasGu/Pirlo/actions/runs/50159758779) did so in 11.62 seconds. Both used 217 prompt tokens and 49 completion tokens. Both produced the same code hash. In each run OpenShell refused inventory, rename and the wrong preset (403), allowed the approved move (204) and returned a JPEG (200). The receiver ledger matched the permitted operations and both workers released their grants. Two passes demonstrate this fixture, with no estimate of reliability on other tasks.

## Choice prompt tuning

The [original choice prompt](https://github.com/SopasGu/Pirlo/actions/runs/50162085770) matched 4 of 7. Follow-up wording matched 5, then 6, then 6. After the terminal labels were unified under REPORT and the goal stated the prerequisites, the [final standalone check](https://github.com/SopasGu/Pirlo/actions/runs/50162816639) matched 7 of 7. We tuned the prompt on those same seven inputs at temperature 0 with a fixed seed. The score says little about new tasks or different wording.

## Integrated choice results

Both runs used Qwen2.5-Coder-1.5B-Instruct Q4_K_M on the CPU of a disposable GitHub runner. Each run included one approved front session and one other front session.

| Run | Other front session | Decisions matched | Code generation | Time left when release was selected |
| --- | --- | --- | --- | --- |
| [Single host](https://github.com/SopasGu/Pirlo/actions/runs/50163037575) | Owner denied | 8 of 8 | 9.98 s | 53.55 s |
| [Nested VM](https://github.com/SopasGu/Pirlo/actions/runs/50163031823) | Owner did not respond for two minutes | 8 of 8 | 6.65 s | 64.45 s |

The approved front worker ran five probes. OpenShell blocked inventory, rename and preset 0. The receiver saw the authorized move to preset 1 and the snapshot, plus the separate status worker's allowed inventory read. The other front session ended without execution and Qwen reported the correct reason. Pirlo's activity history confirmed both authorized workers released their grants. The lab also checked sandbox removal and the combined reply in the parent session.

## Known limitations of the choice variants

Qwen never sees OpenClaw's prompt, tool schemas or raw tool results. It sees a fixed goal, fixed action meanings and one of seven compact histories that the fixture derives from validated plugin replies. The fixture still emits the tool calls, binds grant IDs and arguments, and checks every choice against an oracle. So a pass shows that the model picked the expected label in each observed state of this fixture. It does not show native tool calling, recovery from a wrong step or behavior on other tasks. `pirlo_access_status` is always allowed but never expected. Every integrated run includes one two-minute approval timeout.

The lab hosts reported that OpenClaw's optional process isolation lacked systemd delegation. The nested VM and OpenShell worker sandboxes are separate controls. The nested setup shares the host's hypervisor. Neither setup establishes isolation across independently provisioned machines.

## Running the variants

Choose one command for the mode you want after setting `ref`. The last command watches the latest OpenClaw run on that branch.

```sh
ref="$(git branch --show-current)"
gh workflow run openclaw.yml --ref "$ref" -f model=true -f isolated=true      # live code turn, scripted choices
gh workflow run openclaw.yml --ref "$ref" -f choices=check                    # seven observations, no tools
gh workflow run openclaw.yml --ref "$ref" -f choices=front -f isolated=true   # front choices, front denial
gh workflow run openclaw.yml --ref "$ref" -f choices=front-timeout -f isolated=false  # front timeout, token mode
gh run watch "$(gh run list --workflow openclaw.yml --branch "$ref" --limit 1 --json databaseId --jq '.[0].databaseId')"
```

Set `isolated=false` for the token mode. The `front` variants turn on the model without `model=true`.
