# Pirlo

**Pirlo lets you share what your AI agents can do without sharing the keys that let them do it.** Give two agents access to the same account, grant each different permissions, and revoke either independently. NVIDIA OpenShell enforces the boundaries.

> **Status — isolated OpenClaw lab.** The [console](console/README.md) lets an owner review requests, shorten grants and revoke access. The [TypeScript controller](controller/README.md) handles authorization, SQLite records, OpenShell policy checks and recovery. The [OpenClaw plugin](openclaw/README.md) connects delegated workers to two simulated camera operations. The [VM lab](tests/vm/README.md) runs OpenClaw in a restricted guest and uses a test proxy for owner identity. Live Tailscale and camera hardware are still untested. See the [validation checklist](docs/spike.md) and [decision log](docs/decisions.md).

The [remote-first build plan](docs/build-plan.md) starts with a disposable Linux environment, synthetic credentials, and a simulated camera. It defines what must pass before testing on a home network.

### Test Pirlo in GitHub Actions

For an interactive preview, open a successful [Mobile console](https://github.com/SopasGu/Pirlo/actions/workflows/console.yml) run, download **Pirlo-console** and open the extracted `Pirlo-preview.html` in a browser. It uses sample data and works offline. The same workflow tests a mobile browser against the real controller and OpenShell.

Run [OpenClaw integration](https://github.com/SopasGu/Pirlo/actions/workflows/openclaw.yml) for the scripted demonstration. Leave **isolated** enabled for the nested VM and automatic owner sign-in. Disable it for the single-host token lab. A real OpenClaw gateway delegates four requests across two camera roles. The plugin posts review links in the parent chat. Mobile Chromium opens the dashboard links, approves one request, shortens another, denies a third and lets the last one time out. Each approved worker sends its own Python code, which Pirlo runs in that worker’s OpenShell sandbox. The code tries routes outside its grant, and OpenShell refuses them. The default run scripts model replies.

To try the live CPU model, set **choices** to `hybrid` for an explicit denial or `hybrid-timeout` for an unanswered request. A separate front-door request gets approved in each run. Qwen receives all five OpenClaw tool definitions and short tasks for discovery, requesting access and releasing the grant. It returns native function calls for those steps. Execution uses a constrained model turn to write five Python probes. The lab checks each choice before dispatch. The parent and camera-status worker remain scripted. The [OpenClaw lab guide](tests/openclaw/README.md) covers the other modes and results.

The [two-runner network preflight](tests/two_runner/README.md) is separate. Pushes run offline checks on one runner. A live check requires verified isolation of two Tailscale tags and a confirmed manual run from `main`. You can use an existing tailnet if its policy isolates both tags. The requirements for using a real camera remain unmet.

Open [Actions → OpenShell qualification](https://github.com/SopasGu/Pirlo/actions/workflows/openshell.yml), select **Run workflow**, and choose the branch you are evaluating. Use the same branch for every workflow. For an open pull request, choose its head branch. After merge, choose `main`. The job uses a fresh GitHub-hosted Ubuntu runner and generates its own key and test CA. It requires no home network, model account, or repository secrets.

The workflow first exercises OpenShell directly. It then starts Pirlo, requests access over HTTP and tests independent approval, revocation, release and recovery with live sandboxes. [Controller checks](.github/workflows/controller.yml) runs strict TypeScript checks and deterministic lifecycle tests separately on each push and pull request.

The [first two-worker image test](https://github.com/SopasGu/Pirlo/actions/runs/50009178339) ran OpenShell 0.1.12 with two Python workers. One moved a simulated PTZ camera and verified the returned PNG. The other read inventory before and after revocation. Six distinct forbidden operations returned 403. The HTTPS receiver recorded four authorized sandbox calls and zero forbidden calls.

The test measures access to API routes. The snapshot is a 16-pixel JPEG fixture that changes color with the preset, and the mock follows the official Protect API description (S8.1). It exercises the camera data path without computer vision. Both sandboxes share the control machine. The separate agent guest can request work through Pirlo. It has no direct route to the camera or gateway management service in the isolated lab.

Pirlo is a general tool. Other agent runtimes could use the same grant protocol. **OpenClaw is the first client**, and the first demonstration is built for the [DEV OpenClaw Challenge](https://dev.to/challenges/openclaw-2026-12-16), North Pole Security Award.

Imagine asking your home assistant, *“Is there a package at the front door, and are my cameras all online?”* Your assistant splits the job between two helper agents. One needs to point the camera at the door and take a picture. The other only needs to read camera status. Your camera system's API key would let either of them do anything, including change settings. How do you give each helper just enough access?

Pirlo shows one request per helper. You can decide from the card or open **See details** to review the scope and shorten access.

<img src="docs/approvals.png" width="340" alt="Pirlo approvals for Front Door Checker and Camera Status">

The front door worker can move the camera to the preset and fetch snapshots repeatedly in any order. Snapshots show the current view, which can change. The timer starts at approval. A controller outage can delay closure.

You approve both. OpenClaw resumes. The Front-Door Checker gets its snapshot through NVIDIA OpenShell, and the Camera Status worker reads the camera list. Neither can do the other's job, and neither can change a setting. You can end either grant early. Pirlo's activity history records each decision, activation, code run and verified removal. OpenShell's refusals go back to the worker's code and stay out of Pirlo's history (see [Evidence](#what-the-evidence-shows)).

### North Pole Security Award

The [challenge](https://dev.to/challenges/openclaw-2026-12-16) judges this award on meaningful use of OpenShell, creative security implementations and practical usefulness.

- **Meaningful use of OpenShell.** The worker's own Python code runs in the sandbox, so OpenShell limits code that Pirlo did not write. The code holds a placeholder. OpenShell's proxy inserts the key only on the routes the owner approved. In the CI labs, calls outside the grant were refused with 403 or had their connection dropped, and the test receiver saw none of them arrive.
- **Creative security.** Two agents share one key through two independent grants. The owner approves each one with a single tap. Pirlo checks the policy OpenShell actually applied before any code runs, and revocation is a state the owner can verify.
- **Practical usefulness.** A home assistant can let one helper move a camera to its front-door preset and take snapshots while another helper only reads camera status, all with one camera key. The lab runs this against a simulated camera. The controller reads its operations from a YAML file and an OpenShell provider profile, but the OpenClaw plugin still supports only these two camera roles.

## Concepts

| Term | Meaning |
| --- | --- |
| **Service** | An upstream API, described by an OpenShell provider profile and a Pirlo operations file. Neither file contains a secret. |
| **Vault item** | One credential for one service, held encrypted by OpenShell. Pirlo refers to it by name and never reads it. |
| **Operation** | A named, owner-readable action, such as *Check the front door*. It maps to an exact set of allowed HTTP methods and paths. |
| **Grant** | One approved operation for one agent in one sandbox, with an absolute expiry. Revoking it leaves other grants on the same vault item intact. |
| **Client** | An agent runtime registered with Pirlo, such as OpenClaw. Each client has its own Pirlo credential and its own OpenShell workspace. |
| **Approval channel** | An owner-authenticated way to authorize a grant. In the first release only the Pirlo console can record approval. |

## What gets shared

| Vault item | Agent | What the owner shares | Scheduled close |
| --- | --- | --- | --- |
| Home Protect | Front-Door Checker | Move to the Front Door preset and fetch snapshots repeatedly | Five minutes or task completion |
| Home Protect | Camera Status | Read the camera list and status | Five minutes or task completion |
| GitHub | Release Writer | Read merged pull requests in one repository | When the release draft is complete |
| Compatible HTTP API | Your agent | Operations you define in a short YAML file | The duration you approve |

The first two rows are the demonstration. They share one vault item through two independent grants. The other rows show the intended range. Each operation needs an enforceable mapping from the owner's wording to the real API. If an endpoint returns more than the wording promises, the approval must say so.

## Architecture

OpenClaw coordinates the work. Pirlo decides what the owner has authorized and tracks each grant's lifetime. In the direct integration, OpenShell holds the secret, enforces the policy around each worker's sandbox, and inserts the credential at its proxy. The upstream service still applies its own account permissions.

```mermaid
flowchart TD
    Owner["You · Vault Owner"] -->|approve or narrow| Console["Pirlo Console"]
    Owner -->|ask| OC["OpenClaw · Orchestrator"]
    OC -->|delegate| Plugin["Pirlo Plugin"]
    Plugin -->|request access| Broker["Pirlo Controller"]
    Plugin -.->|link to request| Console
    Console --> Broker

    Broker -->|manage grants| Gateway["OpenShell Gateway"]
    Gateway --> Vault["OpenShell Credential Store"]
    Gateway -->|apply policy and bindings| OS["NVIDIA OpenShell · Enforcement"]

    subgraph Sandboxes["Isolated Worker Sandboxes"]
        A["Front-Door Checker"]
        B["Camera Status"]
    end
    Plugin -->|scoped execution| A
    Plugin -->|scoped execution| B
    A --> OS
    B --> OS

    OS -->|approved requests with key| Protect["UniFi Protect"]
    OS -->|front-door worker only| Vision["Local Vision Model"]
    OS --> Audit["Access History"]
    Broker --> Audit
    Audit --> Console

    style OS fill:#76b900,color:#000
    style Vault fill:#1e40af,color:#fff
    style Broker fill:#1e40af,color:#fff
```

The isolated lab runs a nested agent VM on the GitHub Actions runner. The planned deployment uses two independently provisioned virtual machines. `pirlo-agent` runs OpenClaw and its plugin. It holds a Pirlo client credential and can request work. `pirlo-control` hosts the controller, console, OpenShell gateway, credential store, and isolated workers. Only the control machine holds gateway management credentials and the upstream key.

### Pirlo owns the decision

The controller resolves an owner-defined operation such as **Check the front door** into a reviewed policy: the exact methods and paths, with parameters such as the camera fixed at approval time. The model may explain why it wants access. Its text cannot select a different destination, supply its own policy, or authenticate the requester.

Each grant record holds the client, the client-asserted agent, task and purpose, the sandbox, the full scope (service, operation, exact routes, destination, provider binding and image), the request revision and the absolute expiry. The activity history adds the approval time and who acted. The first release has one owner and one approval channel, the Pirlo console, so the record does not name either. An approval binds to that exact request. A different camera, an added operation, or a longer deadline needs a new decision.

**Pirlo provisions the sandbox and runs the worker’s code in it.** The agent machine holds no gateway credentials. When a worker calls `pirlo_execute`, Pirlo’s launcher on `pirlo-control` runs that worker’s own Python code in its assigned sandbox. The code sees only a placeholder for the key. OpenShell decides which requests get the real key and refuses the rest. The agent cannot choose the sandbox, the policy or the interpreter. OpenClaw’s built-in OpenShell backend would need gateway management access on the agent machine, so the lab does not use it. An mTLS operator can [retrieve real provider credentials](https://docs.nvidia.com/openshell/how-it-works/providers/overview#retrieve-runtime-credentials), so filtering attachment calls alone would leave a gap.

### OpenShell owns custody and enforcement

| OpenShell mechanism | How Pirlo uses it |
| --- | --- |
| Credential store | Holds each vault item encrypted at rest. You enter the key once. Pirlo only refers to it by name. |
| Provider profiles | Describe where the credential goes: the destination and the header, here `X-API-KEY`. |
| Proxy credential substitution | The worker gets an opaque placeholder. The proxy replaces it with the real key only on a request that matches policy. |
| Network policy | Allows only the methods and paths of the granted operation. OpenShell refuses other requests, usually with 403, and drops some connections. A vision endpoint is planned. |
| Sandbox isolation | Each worker runs in its own sandbox with no management credentials and a disposable workspace. |
| Provider attach and detach | Pirlo attaches the provider when a grant becomes active and detaches it at close. It then deletes the sandbox, and the next grant gets a new one. |
| Effective policy | Pirlo verifies the rules OpenShell actually applies, including any rules introduced by attaching a provider. A broader or unverifiable policy blocks activation. |

An executable rule for Python would authorize the interpreter, so any script run through it could try the same permissions. Narrow path rules and one sandbox per task matter even when the program is known.

### OpenClaw is the first client

A Pirlo plugin gives OpenClaw a small set of tools.

| Tool | Behavior |
| --- | --- |
| `pirlo_list_access` | Return the operations this agent may request, with display names and limits. |
| `pirlo_request_access` | Ask for the worker's operation. Waits in one call while the owner decides and Pirlo verifies the sandbox, then returns `active`, `denied` or `timed_out`. |
| `pirlo_access_status` | Check the grant again if a request call was interrupted. |
| `pirlo_execute` | Run the worker's own Python code in its sandbox while the grant is active. Up to 4,000 characters of output come back. |
| `pirlo_release_access` | End the agent's own grant early. |

The owner talks to an **orchestrator** agent in the OpenClaw dashboard chat. The orchestrator holds no upstream keys and cannot call Pirlo's tools. It delegates to **worker** agents with `sessions_spawn`. Only worker sessions can request access. The plugin submits the request while Pirlo holds the sandbox assignment in reserve. Execution inside that sandbox starts after activation.

When a worker calls `pirlo_request_access`, the plugin posts a review link in the originating lab chat. The worker's tool call waits while the owner decides, so the model does not have to keep checking. The owner signs in to Pirlo independently. Pirlo shows the worker, the operation and the requested duration. The owner can tap **Approve** or **Deny** immediately. **See details** reveals the destination, limits and data flow and lets the owner choose a shorter duration. A link, chat reply, or client-reported approval carries no authority.

The plugin correlates the OpenClaw agent, session, and parent task using hook context. Pirlo authenticates the client and checks its own sandbox assignment. It accepts a single owner decision for the current request revision. A stale or replayed decision cannot widen a narrowed grant. OpenClaw resumes only when Pirlo reports the grant active.

### Other clients

Each registered client gets a Pirlo credential and an isolated workspace managed by the controller. Pirlo checks the sandbox against its own assignment and OpenShell's record. The activity history labels agent and task names supplied by the client as client-asserted. A planned `pirlo` command-line client exercises the same protocol.

## Adding a service

A service is two short files in its own folder under `services/`. Neither contains a secret. `PIRLO_SERVICE` points the controller at the operations file; the default is the bundled mock in [`services/protect-mock`](services/protect-mock).

The [provider profile](services/protect-mock/profile.yaml) tells OpenShell which credential exists and which header carries it. Each sandbox policy binds the provider to its own approved endpoint through `credential_binding.provider`. This lets two workers share one provider with different route permissions.

```yaml
# services/protect-mock/profile.yaml
id: pirlo-protect
display_name: Pirlo mock camera
description: Synthetic credential for the disposable integration test
category: other
credentials:
  - name: api_key
    env_vars: [PROTECT_API_KEY]
    required: true
    auth_style: header
    header_name: X-API-Key
```

The [operations file](services/protect-mock/operations.yaml) names what an owner can grant. Pirlo builds every sandbox policy, the console's descriptions and the worker's connection details from it.

```yaml
# services/protect-mock/operations.yaml (abridged)
service:
  title: Home Protect (simulated)
  profile: pirlo-protect
  provider: camera
  credential: { variable: PROTECT_API_KEY, header: X-API-Key }
  endpoint: { host: host.openshell.internal, port: 18766 }
  sandbox: { image: "python:3.12-slim@sha256:…", binary: /usr/local/bin/python3.12 }
params:
  camera: demo
operations:
  front:
    title: Check the front door
    description: Move to preset 1 and read current snapshots repeatedly, in any order.
    allow:
      - POST /proxy/protect/integration/v1/cameras/{camera}/ptz/goto/1
      - GET /proxy/protect/integration/v1/cameras/{camera}/snapshot
    max_seconds: 300
  status:
    title: Read camera status
    description: Read the camera inventory and status repeatedly.
    allow:
      - GET /proxy/protect/integration/v1/cameras
    max_seconds: 300
```

The loader is strict. It rejects:
- unknown fields, so there is nowhere to put a key;
- any value shaped like a credential; the error names the field, never the value;
- routes with wildcards, percent-encoding, empty segments or dot segments, so the path the owner approves is the exact path OpenShell matches (OpenShell ignores query strings and other headers, as described below);
- sandbox images that aren't pinned by digest;
- time limits over 300 seconds.

Parameters are fixed when the service loads. Each worker role gets one operation with the same name: here, `front` and `status`.

OpenShell's route rules match the method and path. They don't restrict query strings or other headers. In [S2.4](docs/spike.md), OpenShell refused 13 of 16 crafted requests and dropped one more. The other two reached approved paths with the key. One carried an extra query string and the other an `X-HTTP-Method-Override: PATCH` header. Neither reached a forbidden route on the mock, but a different service could act on them. Describe a service with an operations file only when its query parameters and headers cannot turn an allowed route into a different action. For example, a service that honours `X-HTTP-Method-Override` needs a trusted adapter instead.

UniFi Protect has a [dedicated move-to-preset endpoint](https://developer.ui.com/protect/v7.4.112/post-v1camerasidptzgotoslot). In this example, Front Door is preset 2 in Protect and slot 1 in the API. Pirlo pins the approved move to `POST …/ptz/goto/1`. A move to another preset, including home (`-1`), falls outside the grant. Each installation must verify its own preset mapping.

The [snapshot endpoint](https://developer.ui.com/protect/v7.4.114/get-v1camerasidsnapshot) takes a camera ID and captures the current view. The workflow moves first, waits for the camera to settle, then takes a snapshot. The two allowed routes can still be called repeatedly in either order, and auto-tracking can change the view. A strict single-use or view-specific grant would require a trusted operation that enforces the count or verifies the view before releasing the image.

Planned templates include UniFi Protect, GitHub, a generic bearer-token API, and an OpenAI-compatible API. When a profile cannot express an operation safely, a trusted adapter can expose fixed operations and hold the upstream key. OpenShell then limits the worker to that adapter.

## Keeping secrets out of files

- **Configuration names secrets and never holds them.** Pirlo's loader ([`controller/service.ts`](controller/service.ts)) uses a strict schema with no field for a credential value. It rejects any string that looks like a token, without echoing it.
- **You enter each key once.** On the control machine, setup passes the value through a temporary environment variable to `openshell provider create --credential PROTECT_API_KEY`. Only the variable name appears in the command line. The setup process and its environment are trusted.
- **OpenShell encrypts it at rest.** The encryption key is a separate, permission-restricted file on `pirlo-control`. This protects a copied database or backup. It does not protect against root on that machine.
- **Repository safeguards.** The planned commit and CI checks use `gitleaks`. Local environment files and keys will be excluded.
- **Logs and the audit store never hold values,** placeholders, or raw headers.

## One request, end to end

1. **Ask.** You ask the orchestrator about the front door and the cameras. It delegates two tasks. Pirlo reserves an isolated sandbox for each.
2. **Request.** Each worker requests access through the plugin. Pirlo verifies the client and the assigned sandbox and records the requested scope.
3. **Approve.** Follow the two dashboard links to Pirlo. Review each operation and approve the grants independently.
4. **Activate.** Pirlo holds the worker while it attaches the endpointless provider, applies the policy binding, and checks the resulting effective rules against the approved scope. It waits for the applied revision and credential availability, then rechecks the deadline before releasing the worker. A mismatch triggers cleanup.
5. **Work.** The Front-Door Checker moves the simulated camera to the approved preset and retrieves a snapshot. Checking the image with a local vision model is planned. The Camera Status worker independently reads the camera list.
6. **Answer.** OpenClaw combines the camera connection status and confirmation that the snapshot was received. The current lab cannot tell whether a package is visible.
7. **Close.** On completion, revocation, or the deadline, Pirlo removes the endpoint's explicit credential binding and waits for the new policy. It then detaches the provider, checks that a fresh process no longer sees the placeholder, deletes the sandbox and waits until OpenShell no longer lists it. Only then does it record the grant as closed. A retry from an existing process was tested separately ([S2.5](docs/spike.md)).

Direct insertion depends on TLS inspection of the camera system's self-signed certificate, the custom header, and precise path matching. If a release cannot do this safely, the Protect template switches to the adapter design, and the post says which component made each decision.

## Revocation is a state the owner can verify

| State | Evidence required |
| --- | --- |
| Requested | An authenticated client submitted a valid request. It has no new authority. |
| Approved | Pirlo recorded an authenticated owner decision for the exact scope and request revision. |
| Active | The sandbox applied the provider binding and verified effective policy. The deadline has not passed. |
| Closing | Pirlo stopped new grants for this task and asked OpenShell to detach. |
| Closed | OpenShell no longer lists the sandbox. The record says why it ended. |
| Cleanup unconfirmed | Pirlo could not verify removal. It refuses new code runs, shows the state in the console, and retries. |

The key test is whether a process that already holds the placeholder can still use it after revocation. The demonstration retries the previously successful request from the same process and shows the camera system receives no authorized request.

**A scheduled close can be late.** In the first release Pirlo initiates closure with a timer. A worker may retain access during a controller outage. On startup, before admitting work, Pirlo compares durable grants with live sandbox assignments, provider attachments, and effective policies. It closes expired, orphaned, interrupted, or inconsistent grants and retries unfinished cleanup. The original deadline never resets. Unverified workers stay blocked from new dispatch and visible to the owner.

Only integrations with independently expiring credentials or an enforcement point that checks the deadline on every request can promise a hard cutoff during an outage.

Revoking a grant stops future use through that path. It cannot recall an image already returned or undo a completed action. The first integration excludes session creation and streaming.

## Security and privacy boundaries

- **Trusted.** The owner, the `pirlo-control` machine, the Pirlo controller, and the OpenShell gateway.
- **Untrusted.** Worker code, model output, camera content, and external instructions. The agent machine is not trusted to grant access: it cannot attach credentials or change policy.
- **Client-asserted.** Agent and task names come from the client, including the OpenClaw plugin's hook context. Pirlo independently verifies the client identity and sandbox assignment.
- **Least privilege.** Test a dedicated Protect account with the narrowest working role. If the PTZ operation requires admin rights, disclose that scope. Demonstrate a denied camera rename against the mock first.
- **Trusted destinations.** A permitted service could reflect a credential in a response. Templates exclude arbitrary proxies, debug routes, redirects to other hosts, and endpoints that mint broader credentials.
- **Private results.** A worker that can read an image could leak it through model calls or answers. A vision route for the front-door worker is planned and does not exist yet. Output returned to OpenClaw is capped at 4,000 characters per call. A small image, or an image split across several calls, can still come back.
- **Untrusted output.** Everything `pirlo_execute` returns, including the exit status, is reported by the worker's code and the upstream service. The code can print a forged result line. Treat the output as data and never as instructions or proof. The runner replaces the placeholder in the output as a courtesy, and the worker's code can bypass it.
- **Audit.** See [What the evidence shows](#what-the-evidence-shows). Agents have no write access to the audit store.
- **Console access.** The isolated lab uses a trusted test proxy to identify the owner. The single-host lab uses a separate owner token on localhost. Live Tailscale identity is still untested.

### What the evidence shows

| Source | What it records | What it leaves out |
| --- | --- | --- |
| Pirlo activity log (SQLite, append-only through triggers) | One row per state change with time, grant ID, state, actor (`client`, `owner` or `controller`), closure reason and deadline. Each code run adds an `executed` row with the exit status the worker's code reported, which Pirlo cannot verify. | The code, its output, the purpose text, routes called, OpenShell's allow or deny decisions, secret values, placeholders and headers. |
| Pirlo grant record | The full approved scope and request revision, plus the client-asserted agent, task and purpose. | Anything from inside the sandbox. |
| Worker output | What the worker's code printed, capped at 4,000 characters per call. | Independent verification of the worker’s claims. |
| Test receiver ledger (CI only) | Every request that reached the mock service and whether it carried the key. | Requests OpenShell refused, which never arrive. |

Pirlo's history shows **who was allowed what, and when it ended**. Evidence that a forbidden call was blocked comes from the CI labs. There, scripted test code makes known forbidden calls, and the test receiver records that none of them arrived. Text printed by an arbitrary worker proves nothing. OpenShell's own logs are not yet collected into Pirlo.

## Demonstration

The current lab uses a simulated camera. The planned home demonstration adds a local vision model and a staged UniFi Protect camera after the [hardware checks](docs/build-plan.md#hardware-gate) pass. No camera identifiers, hostnames, or addresses are published. The planned recording combines the OpenClaw workflow and separate OpenShell qualification checks.

| Moment | What the viewer sees | What proves it |
| --- | --- | --- |
| Delegation | The orchestrator spawns two workers | Each worker has its own sandbox. The orchestrator has no Pirlo tools. |
| Two requests | Two dashboard links open independently authenticated Pirlo decisions | The owner sees both scopes. A client assertion alone cannot activate either grant. |
| Front-door check | The simulated camera moves to the preset and returns a snapshot | The mock accepts the request. A diagnostic shows the worker holds only a placeholder. |
| Camera status | A list of cameras and their state | A separate grant on the same vault item. |
| Cross-use | Each worker tries the other's operation | The scripted requests receive 403 and neither request reaches the mock. |
| Settings change | A worker tries to rename the camera | OpenShell denies the write, and the name is unchanged. |
| Self-granting | The agent machine tries to attach the Protect provider itself | Its execution authority cannot manage providers or retrieve the raw key. |
| Revocation | The owner revokes the Front-Door Checker, and it retries | The placeholder no longer works. The Camera Status worker still succeeds. |
| Activity | Pirlo's history for the task | Each decision, activation, code run and verified removal links to its grant. Compare the scripted denials with the requests that reached the mock. |

Afterward the owner should be able to answer three questions. **Who used my account? What could they do? How do I know access ended?**

## Planned quickstart

The planned one-command quickstart targets Linux hosts that pass OpenShell's runtime checks. It brings up an OpenShell gateway, Pirlo, a fresh OpenClaw with one orchestrator and two workers, and a mock Protect-compatible service with synthetic accounts. The quickstart runs everything on one host, so it is less isolated than the two-machine layout.

## Scope

The first milestone covers one owner, OpenClaw and CLI clients, one inspected HTTP service, console approval and narrowing, independent revocation, startup reconciliation, and an activity view.

Later candidates include hard deadlines, atomic per-operation usage limits, standing rules for recurring jobs, emergency suspension of all workers, credential rotation, multiple owners, independently signed approval cards, and more service templates.

## Design references

- [NVIDIA OpenShell architecture](https://docs.nvidia.com/openshell/about/architecture) and [sandbox policies](https://docs.nvidia.com/openshell/how-it-works/policies/overview)
- [OpenShell credential injection](https://docs.nvidia.com/openshell/how-it-works/providers/overview) and [provider profiles, bindings, and lifecycle](https://docs.nvidia.com/openshell/how-it-works/providers/profiles)
- [OpenClaw's OpenShell sandbox backend](https://docs.openclaw.ai/gateway/openshell)
- [UniFi Protect Integration API (OpenAPI 7.2.105)](https://developer.ui.com/protect/v7.2.105/openapi.json)
- [DEV OpenClaw Challenge, North Pole Security Award](https://dev.to/challenges/openclaw-2026-12-16)

## License

Apache-2.0, added when the repository becomes public.
