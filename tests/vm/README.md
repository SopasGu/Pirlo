# Isolated OpenClaw lab

Run [OpenClaw integration](https://github.com/SopasGu/Pirlo/actions/workflows/openclaw.yml) with **isolated** enabled. It uses one GitHub-hosted Ubuntu control VM and a nested Ubuntu 24.04 KVM guest with its own kernel, disk, account and network stack. It uses synthetic credentials and scripts model replies by default. The [optional Qwen modes](../openclaw/README.md) run inference on the control VM. No repository secrets, home services or tailnet membership are needed.

The workflow fails if the runner cannot provide KVM. GitHub [does not guarantee nested virtualization](https://docs.github.com/en/actions/reference/runners/github-hosted-runners). Run with **isolated** disabled to repeat the earlier single-host token test. That run cannot establish a VM boundary.

## Trust and connections

| Component | Location | Access |
| --- | --- | --- |
| Pirlo, SQLite, OpenShell gateway and provider | Control VM | The controller manages the worker sandboxes and stores grant history. |
| OpenClaw and plugin | Restricted guest | Two worker tokens, its own dashboard credential, the client API and the fixture endpoint. |
| Owner browser | Control VM | Separate mobile Chromium contexts for the dashboard and the Pirlo owner origin. Only the Pirlo context receives a test client certificate. |
| Camera simulator | Control VM | Receives the approved OpenShell calls and records the route and authentication outcome. |

[agent.sh](agent.sh) verifies the Ubuntu cloud image against its signed checksum, provisions an ephemeral SSH key and boots QEMU with restricted user networking. The image follows the current Noble build. The log records the image hash and kernel version. There are no shared filesystem mounts or forwarded SSH agents.

The optional model server listens on the control VM’s loopback port 18893. The guest talks to the fixture, which sends only bounded synthetic inputs to Qwen. The control VM initiates SSH. Two reverse forwards let the guest use the worker API on port 18767 and the fixture model on 18890. A local forward lets the test browser reach the guest dashboard on 18789. All three bind to loopback. The owner proxy, Docker socket, camera simulator, controller database and gateway management credentials remain on the control VM. The VM and its disk are discarded at teardown.

[check.py](check.py) runs as the unprivileged guest account. It checks the lab's known service ports, verifies that the worker API works, and tries to read the owner view with a worker token and a forged identity header. The [combined test](../openclaw/drive.py) independently checks the decision history and camera receiver ledger.

## Owner identity

[identity.py](identity.py) substitutes a private test proxy for Tailscale Serve. It accepts a client certificate from the runner’s temporary CA, derives the login from that certificate and replaces incoming identity headers. It forwards the original HTTPS authority and login to a controller-owned Unix socket. The browser trusts the synthetic HTTPS endpoint only within the disposable test context. The harness can also read the socket directly as a trusted control-side auditor.

The checks cover a missing certificate, a forged login, a different owner, a mismatched host, cross-origin requests and owner access after reload. No owner bearer token is configured on the controller in this mode. A real Serve test still needs two tailnet identities and the deployed proxy version.

## Limits

In the [isolated run](https://github.com/SopasGu/Pirlo/actions/runs/50107412694), OpenClaw reported that its optional systemd execution isolation was unavailable inside the guest. The test relies on the VM boundary and on the control-side OpenShell sandboxes for the fixed camera programs.

The outer VM controls the guest. This test models an untrusted agent machine and a trusted control machine. It cannot prove mutual isolation between independent infrastructure providers or protection from a compromised hypervisor. The browser runs on the control VM, so its loopback links are only valid inside the lab. Real phone access, home network policy, model behavior and camera hardware require separate tests.
