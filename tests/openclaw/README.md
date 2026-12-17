# OpenClaw lab

This lab drives pinned OpenClaw 2026.12.14 with Pirlo and OpenShell 0.1.12 against a synthetic Protect mock. It uses generated test keys and never production keys. Playwright acts as the owner in mobile Chromium. This run exercises the mock camera only. It cannot clear the hardware gate.

## Modes

By default the fixture in [drive.py](drive.py) scripts every model turn, including the Python each approved worker runs. The `model` input keeps that script and replaces one step. The approved front worker’s five Python calls come from a single generation by Qwen2.5-Coder-1.5B-Instruct Q4_K_M on the runner CPU. Tool selection stays scripted in both modes, so this lab makes no claim that a live model chose tools.

The `isolated` input, on by default, runs OpenClaw in a nested KVM guest and exercises a simulated trusted proxy identity with a test certificate. With it off, OpenClaw runs under a separate local account and the owner uses a token.

## Code generation boundary

The model sees only a short fixed task and an endpoint map. Its reply is parsed by [code_turn.py](code_turn.py) and never run on the host. A [llama.cpp grammar](code_turn.py) fixes the response shape to five Python calls. It supplies no HTTP methods, camera paths, ordering or responses. The model chooses those methods and paths from the task. The validator accepts only literal `probe` calls, one per mock request, with the approved preset move before the snapshot. This checks the order of calls and cannot establish where a physical camera was pointing. The harness appends those lines unchanged to a fixed runner, and OpenShell enforces the grant inside the sandbox. The lab then checks three denials, the move and a JPEG snapshot, along with the receiver ledger, the grant lifecycle and the parent reply.

A malformed, incomplete, misordered, slow or unreachable reply ends the run as inconclusive with only reason names and counts. Nothing is filled in. Logs carry a code hash, timing and token counts, never model text.

## What is measured

For each role and phase the summary reports the UTF-8 bytes of the messages and tool schemas OpenClaw sent, the fixture's handling time, owner wait and tool wait. Owner wait spans the blocking request call, so it covers the decision and the sandbox start.

The scripted baseline [run 50156203882](https://github.com/SopasGu/Pirlo/actions/runs/50156203882) measured the front worker before execute at 7938 message bytes and 1948 schema bytes, after 30.81 s of owner wait and sandbox start. The status worker measured 7811 bytes, 1948 bytes and 31.77 s.

## What the live turn proves

The [initial token run](https://github.com/SopasGu/Pirlo/actions/runs/50157069338) generated five calls in 9.15 seconds. The [initial VM run](https://github.com/SopasGu/Pirlo/actions/runs/50157268792) produced only one usable call. It failed as inconclusive before executing the incomplete program. That result prompted the format constraint above. There is no fallback to scripted calls in model mode.

With the format constraint, the [token rerun](https://github.com/SopasGu/Pirlo/actions/runs/50159763865) generated all five calls in 6.74 seconds and the [nested VM rerun](https://github.com/SopasGu/Pirlo/actions/runs/50159758779) did so in 11.62 seconds. Both used 217 prompt tokens and 49 completion tokens. Both produced the same code hash. In each run OpenShell refused inventory, rename and the wrong preset (403), allowed the approved move (204) and returned a JPEG (200). The receiver ledger matched the permitted operations and both workers released their grants. Two passes demonstrate this fixture, with no estimate of reliability on other tasks.

The lab hosts reported that OpenClaw's optional process isolation lacked systemd delegation. The nested VM and OpenShell worker sandboxes are separate controls. The nested setup shares the host's hypervisor. Neither setup establishes isolation across independently provisioned machines.

## Running the model variant

```sh
gh workflow run openclaw.yml --ref "$(git branch --show-current)" -f model=true -f isolated=true
```

Set `isolated=false` for the token mode.
