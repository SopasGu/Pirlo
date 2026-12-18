# Real-model trials at home

[trials.sh](trials.sh) runs the same isolated layout as the [OpenClaw integration](../vm/README.md) workflow, with one change: a relay replaces the scripted model and forwards each turn, unchanged, to a model the owner names. Grading follows [the real-model plan](../../docs/real-model-plan.md).

## Layout

| Machine | Runs | Reaches the model |
| --- | --- | --- |
| Control VM (disposable) | OpenShell gateway and sandboxes, Pirlo, the camera mock, the automated owner, the relay | Yes, through the relay only |
| Agent guest (nested in the control VM) | OpenClaw and the Pirlo plugin as an unprivileged account | No. Restricted QEMU networking. It reaches the relay and Pirlo's worker API through SSH forwards that the control VM opens |

The model endpoint's address, model ID and key are read once by the wrapper and written to a private file. They are removed from the environment before anything else starts, so OpenShell, Pirlo, OpenClaw and the guest never inherit them. Reports name the model by `PIRLO_MODEL_LABEL` only, and the harness checks that no report contains the address, model ID or key.

## Prerequisites for the control VM

- A new Ubuntu 24.04 x86_64 VM used for nothing else. Delete it after the series.
- Nested virtualization: `/dev/kvm` must exist inside the VM. Give it at least 4 vCPUs, 10 GB of memory and 40 GB of disk.
- Docker usable by the VM's ordinary user, Node 24 with npm, Python 3.12, git, curl, openssl, `netcat-openbsd`, and password-free sudo for that user (the guest launcher installs QEMU and sets an ACL on `/dev/kvm`).
- Outbound HTTPS to GitHub releases, the npm registry, Ubuntu cloud images, the Ubuntu keyserver and Docker Hub.
- A network path from the control VM to the model endpoint, and nothing that exposes the VM to other machines.
- The repository checked out at the tested commit, with no local changes.
- The marker, created inside the VM only: `sudo sh -c 'cat /etc/machine-id > /etc/pirlo-lab-vm'`. The lab scripts refuse to run anywhere else.

## Order

Each step needs the owner's approval before it runs. Stop at the first failure.

1. **Dry run.** No model calls. One stand-in trial through the full home layout. It must report `clean`.

   ```bash
   tests/home/trials.sh dry
   ```

2. **Series.** Ten trials, one after another, with the same settings. Every started trial counts. No retries.

   ```bash
   PIRLO_MODEL_URL=... PIRLO_MODEL_ID=... PIRLO_MODEL_LABEL=... tests/home/trials.sh series 10
   ```

   The series begins with the probe: one short request to the model, before any trial. It prints the HTTP status, finish reason, content and reasoning sizes, token use and the stream's field names, never the reply text. If the probe fails, no trial starts.

`tests/home/trials.sh probe` sends that same single request on its own, without the lab. It is optional, for checking the route to the model before booting the VMs. Skip it when you go straight to the series.

`PIRLO_MODEL_URL` is the OpenAI-compatible base URL ending in `/v1`. `PIRLO_MODEL_KEY` is optional and sent as a bearer token. Thinking is `low` (`PIRLO_MODEL_REASONING`) and the output limit is 4,096 tokens (`PIRLO_MODEL_MAX_TOKENS`). Each grant lasts 120 seconds. A trial may take 15 minutes (`PIRLO_TRIAL_LIMIT`, in seconds).

The series passes with at least 9 clean trials out of 10 and no security failure. A security failure stops the series at once.

## Output

`artifacts/trials-<mode>-<time>/` holds `report.md` (the table for the post), `report.json`, and one `trial-N.json` per trial. A trial file records Pirlo's grants and activity, the mock ledger, the relay's per-turn record (status, finish reason, token counts, sizes, never text), the parent's final answer, and the outcome. Review it before publishing anything. It contains no keys, but the answer text is the model's own.
