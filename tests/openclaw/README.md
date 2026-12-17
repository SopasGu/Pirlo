# OpenClaw lab

This lab drives pinned OpenClaw 2026.12.14 with Pirlo and OpenShell 0.1.12 against a synthetic Protect mock. It uses generated test keys and never production keys. Playwright acts as the owner in mobile Chromium. This run exercises the mock camera only. It cannot clear the hardware gate.

## Modes

By default the fixture in [drive.py](drive.py) scripts every model turn, including the Python each approved worker runs. The `model` input keeps that script and replaces one step. The approved front worker’s five Python calls come from a single generation by Qwen2.5-Coder-1.5B-Instruct Q4_K_M on the runner CPU. With `choices=disabled`, which is the default, both of these modes behave as before. Tool selection stays scripted, so they make no claim that a live model chose tools.

The `choices` input selects an experiment. Every mode uses synthetic data.

| Mode | What Qwen does | What runs |
| --- | --- | --- |
| `check` | Pick labels for seven fixed observations | Model only |
| `native-check` | Return one structured call for each of the five plugin tools | Schema check only, no dispatch |
| `native-rephrase` | Repeat the schema check with alternate wording and fresh IDs | Schema check only, no dispatch |
| `front`, `front-timeout` | Pick labels for tools and reports and generate the approved worker’s Python | Full synthetic lab |
| `hybrid`, `hybrid-timeout` | Use native discovery, request and release calls, then use the constrained model for execution and reports | Full synthetic lab |
| `history`, `history-timeout` | Like `hybrid`, but discovery and request see OpenClaw's own messages and tools unchanged | Full synthetic lab |

In each integrated run one front session and one status session get approval. By default the other front session receives a denial and the other status session expires. The `-timeout` variants reverse those last two outcomes. The parent and status workers remain scripted.

The `isolated` input, on by default, runs OpenClaw in a nested KVM guest and exercises a simulated trusted proxy identity with a test certificate. With it off, OpenClaw runs under a separate local account and the owner uses a token. Standalone checks ignore `isolated`.

## Native calls and hybrid execution

For each native call, [native_trial.py](native_trial.py) sends a short task and all five tools to the runner’s llama-server with `--jinja`, `tool_choice=required` and parallel calls disabled. No tool is forced by name. [The decoder](native_call.py) checks the returned function name and arguments. The fixture rejects wrong tools and cross-grant IDs before dispatch. These trials measure how a model follows a task at each stage. The fixture supplies that task in place of OpenClaw’s full conversation.

The hybrid runs use the actual tools array received from OpenClaw. Both front sessions list capabilities and request access. The approved session also releases its grant, copying the exact ID from the task. Those five calls come from Qwen. Execution and the two final reports use the compact selector. The fixture binds the execution grant ID, and a separate Qwen generation supplies the five Python probes. This division is fixed before the run. A bad call stops the test without retry or substitution.

In the label-only runs, [front_session.py](front_session.py) checks the plugin replies and maps them to short observations. [worker_choice.py](worker_choice.py) allows the same eight labels on every turn. The fixture checks all eight decisions across the two front sessions and requires one live code generation.

### Integrated hybrid results

| GitHub Actions run | Other front request | Native calls validated | All front decisions | Time left when release was selected |
| --- | --- | --- | --- | --- |
| [Single host](https://github.com/SopasGu/Pirlo/actions/runs/50179814629) | Denied | 5 of 5 | 8 of 8 | 50.15 s |
| [Nested VM](https://github.com/SopasGu/Pirlo/actions/runs/50179819400) | Timed out | 5 of 5 | 8 of 8 | 41.07 s |

Each run verified the receiver ledger, Pirlo grant history, sandbox removal and one combined parent reply. Both approved workers released access. The second front worker stopped without execution. The two runs demonstrate this staged task only. They do not establish autonomous planning, general reliability or physical camera behavior.

### OpenClaw's own conversation

[history_turn.py](history_turn.py) sends the front worker's actual OpenClaw messages and tool array to Qwen unchanged for discovery and the access request. No stage task or summary is added. The scripted parent delegates a goal in plain words ("Get a current snapshot from the front door camera… Camera access needs the owner's approval through Pirlo"), naming no tool or order. Before inference, the history must be text-only, bounded, and at the claimed stage. The reply must be the expected call with no arguments. Release, execution and reports keep the hybrid path.

| GitHub Actions run | Prompt tokens | Time | First call chosen | Result |
| --- | --- | --- | --- | --- |
| [Single host](https://github.com/SopasGu/Pirlo/actions/runs/50181718497), two front sessions | 2,197 and 2,187 | 36.5 s and 45.0 s | `pirlo_request_access` both times | Inconclusive (`wrong_tool`) |
| [Nested VM](https://github.com/SopasGu/Pirlo/actions/runs/50181722616) | 2,191 | 90.1 s | `pirlo_request_access` | Inconclusive (`wrong_tool`) |

With OpenClaw's real conversation, Qwen2.5-Coder-1.5B skipped discovery in all three sessions and asked for access first. The harness refused each call before dispatch. It substituted nothing, and the runs failed as intended. Asking first is a coherent reading of the delegation, and Pirlo would accept it. But the lab's flow expects discovery first, and the expectation was set before the run. These runs show the limit of this small CPU model on the full prompt, which is about three times the stage-task prompt in tokens and two to eight times slower. They say nothing about the demo model. We did not tune the wording afterwards.

## Standalone native experiments

The standalone checks use [schemas from plugin registration](plugin_schemas.mjs), random grant IDs where needed, and no tool dispatch. The [first trial](https://github.com/SopasGu/Pirlo/actions/runs/50177427615) rejected every response because the decoder expected strings and [llama.cpp b8231](https://github.com/ggml-org/llama.cpp/blob/b8231/common/chat.cpp#L124-L139) returns argument objects for non-streamed replies. After adding strict validation for both forms, [one trial passed all five](https://github.com/SopasGu/Pirlo/actions/runs/50177784731).

Full native execution remains experimental. In the [single-host trial](https://github.com/SopasGu/Pirlo/actions/runs/50178012649) and [nested guest trial](https://github.com/SopasGu/Pirlo/actions/runs/50178016710), the execution turn reached the 45-second limit. [Alternate wording](https://github.com/SopasGu/Pirlo/actions/runs/50178203936) produced four valid calls out of five. [A shorter prompt](https://github.com/SopasGu/Pirlo/actions/runs/50179229717) returned five malformed Python calls. A [subsequent trial](https://github.com/SopasGu/Pirlo/actions/runs/50179526056) returned HTTP 500 from the model server on the execution step. Discovery, request, status and release passed in that trial. Each standalone check fails unless all five calls pass. Different prompts and random IDs prevent attributing the failures to wording alone.

## Code generation boundary

For code generation, the model sees only a short fixed task and an endpoint map. Its reply is parsed by [code_turn.py](code_turn.py) and never run on the host. In integrated runs a [llama.cpp grammar](code_turn.py) fixes the response shape to five Python calls. It supplies no HTTP methods, camera paths, ordering or responses. The model chooses those methods and paths from the task. In standalone native checks the Python arrives as the function’s code argument, without this five-line generation grammar. The validator accepts only literal `probe` calls, one per mock request, with the approved preset move before the snapshot. This checks the order of calls and cannot establish where a physical camera was pointing. In integrated runs the harness appends those lines unchanged to a fixed runner, and OpenShell enforces the grant inside the sandbox. The lab then checks three denials, the move and a JPEG snapshot, along with the receiver ledger, the grant lifecycle and the parent reply.

A malformed, incomplete, misordered, slow or unreachable reply ends the run as inconclusive with only reason names and counts. Nothing is filled in. Logs carry a code hash, timing and token counts, never model text.

## What is measured

For each role and phase the summary reports the UTF-8 bytes of the messages and tool schemas OpenClaw sent, the fixture's handling time, owner wait and tool wait. Owner wait spans the blocking request call, so it covers the decision and the sandbox start.

The scripted baseline [run 50156203882](https://github.com/SopasGu/Pirlo/actions/runs/50156203882) measured the front worker before execute at 7938 message bytes and 1948 schema bytes, after 30.81 s of owner wait and sandbox start. The status worker measured 7811 bytes, 1948 bytes and 31.77 s.

## What the live turn proves

The [initial token run](https://github.com/SopasGu/Pirlo/actions/runs/50157069338) generated five calls in 9.15 seconds. The [initial VM run](https://github.com/SopasGu/Pirlo/actions/runs/50157268792) produced only one usable call. It failed as inconclusive before executing the incomplete program. That result prompted the format constraint above. There is no fallback to scripted calls in model mode.

With the format constraint, the [token rerun](https://github.com/SopasGu/Pirlo/actions/runs/50159763865) generated all five calls in 6.74 seconds and the [nested VM rerun](https://github.com/SopasGu/Pirlo/actions/runs/50159758779) did so in 11.62 seconds. Both used 217 prompt tokens and 49 completion tokens. Both produced the same code hash. In each run OpenShell refused inventory, rename and the wrong preset (403), allowed the approved move (204) and returned a JPEG (200). The receiver ledger matched the permitted operations and both workers released their grants. Two passes demonstrate this fixture, with no estimate of reliability on other tasks.

## Choice prompt tuning

The [original choice prompt](https://github.com/SopasGu/Pirlo/actions/runs/50162085770) matched 4 of 7. Follow-up wording matched 5, then 6, then 6. After the terminal labels were unified under REPORT and the goal stated the prerequisites, the [final standalone check](https://github.com/SopasGu/Pirlo/actions/runs/50162816639) matched 7 of 7. We tuned the prompt on those same seven inputs at temperature 0 with a fixed seed. The score says little about new tasks or different wording.

## Integrated label results

Both runs used Qwen2.5-Coder-1.5B-Instruct Q4_K_M on the CPU of a disposable GitHub runner. Each run included one approved front session and one other front session.

| Run | Other front session | Decisions matched | Code generation | Time left when release was selected |
| --- | --- | --- | --- | --- |
| [Single host](https://github.com/SopasGu/Pirlo/actions/runs/50163037575) | Owner denied | 8 of 8 | 9.98 s | 53.55 s |
| [Nested VM](https://github.com/SopasGu/Pirlo/actions/runs/50163031823) | Owner did not respond for two minutes | 8 of 8 | 6.65 s | 64.45 s |

The approved front worker ran five probes. OpenShell blocked inventory, rename and preset 0. The receiver saw the authorized move to preset 1 and the snapshot, plus the separate status worker's allowed inventory read. The other front session ended without execution and Qwen reported the correct reason. Pirlo's activity history confirmed both authorized workers released their grants. The lab also checked sandbox removal and the combined reply in the parent session.

## Known limitations of the label variants

In the label variants Qwen never sees OpenClaw's prompt, tool schemas or raw tool results. It sees a fixed goal, fixed action meanings and one of seven compact histories that the fixture derives from validated plugin replies. The fixture still emits the tool calls, binds grant IDs and arguments, and checks every choice against an oracle. So a pass shows that the model picked the expected label in each observed state of this fixture. It does not show native tool calling, recovery from a wrong step or behavior on other tasks. `pirlo_access_status` is always allowed but never expected in the integrated runs. Every integrated run includes one two-minute approval timeout. The hybrid runs use real schemas and arguments for access management. They still use short tasks, supply the release grant ID to copy, and stop on the first wrong call.

The lab hosts reported that OpenClaw's optional process isolation lacked systemd delegation. The nested VM and OpenShell worker sandboxes are separate controls. The nested setup shares the host's hypervisor. Neither setup establishes isolation across independently provisioned machines.

## Running the variants

Choose one command for the mode you want after setting `ref`. The last command watches the latest OpenClaw run on that branch.

```sh
ref="$(git branch --show-current)"
gh workflow run openclaw.yml --ref "$ref" -f model=true -f isolated=true      # live code turn, scripted choices
gh workflow run openclaw.yml --ref "$ref" -f choices=check                    # seven observations, no tools
gh workflow run openclaw.yml --ref "$ref" -f choices=front -f isolated=true   # front choices, front denial
gh workflow run openclaw.yml --ref "$ref" -f choices=front-timeout -f isolated=false  # front timeout, token mode
gh workflow run openclaw.yml --ref "$ref" -f choices=native-check             # five native calls, no dispatch
gh workflow run openclaw.yml --ref "$ref" -f choices=native-rephrase          # five alternate requests, no dispatch
gh workflow run openclaw.yml --ref "$ref" -f choices=hybrid -f isolated=true  # native access calls, front denial
gh workflow run openclaw.yml --ref "$ref" -f choices=hybrid-timeout -f isolated=false  # native access calls, front timeout
gh run watch "$(gh run list --workflow openclaw.yml --branch "$ref" --limit 1 --json databaseId --jq '.[0].databaseId')"
```

Set `isolated=false` for the token mode. Every `choices` value except `disabled` turns on the model without `model=true`. The default run, with `choices=disabled` and `model=false`, stays fully scripted.
