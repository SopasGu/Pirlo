# Pirlo

**A self-hosted credential manager for AI agents.** Pirlo would let you give an OpenClaw agent permission to use an account for a specific task while keeping the underlying API key out of the agent's hands.

> **Status — design proposal.** This repository captures the product concept. All screens, workflows, and security properties below are proposed. There is no implementation or tested integration yet.

Imagine asking your home assistant, *“Can you check whether there's a package by the front door?”* You want it to see one camera, briefly. Your Protect API key might also unlock every other camera in the house. How do you share just enough access to get an answer?

Pirlo would show you a request like this.

> **Camera Reviewer wants to use Home Protect**<br>
> **Purpose** — Check for a delivery<br>
> **Allowed** — Read the front-door snapshot for the next five minutes<br>
> **Processing** — Approved local vision model<br>
> **Returns** — A short answer and capture time<br>
> **Expires** — When this task ends or the five minutes elapse, whichever comes first
>
> **Approve for 5 minutes** · **Shorten access** · **Deny**

You approve. OpenClaw resumes the task, retrieves the snapshot through NVIDIA OpenShell, and reports what it can see. You can end access early. The activity history records which worker used the grant, what OpenShell denied, and when revocation was verified.

## What gets shared

The product borrows the familiar idea of a shared vault. The owner organizes accounts, chooses who can use each one, and reviews activity. The unit of sharing is a **grant**. A grant ties one authenticated worker to a set of permitted operations, resources, and time limits.

| Vault item | Agent | What the owner could share | When access ends |
| --- | --- | --- | --- |
| Home Protect | Camera Reviewer | Fetch the front-door snapshot and run local vision | Five minutes or task completion |
| Home Network | Device Onboarding | Read connected clients to identify a newly powered device | End of the onboarding session |
| GitHub | Release Writer | Read merged pull requests in one repository | When the release draft is complete |
| Model registry | Research Assistant | Download an approved model artifact | At the end of the download window |

These are candidate integrations. Each needs an enforceable mapping from the owner's wording to the actual API. For example, if a client-list endpoint returns every device, the approval must say so. Showing only the new device would require a trusted service that filters the response before the worker sees it.

### The owner's view

- **Vault** — Store a credential in an encrypted backend, name it, identify its issuer, and define which operations may be delegated. Offer rotation and recovery through the backend.
- **Agents** — Register a trusted OpenClaw identity, review its permitted requests, and see which isolated workers currently have access.
- **Inbox** — Inspect the exact resource, operation, duration, and output destination. Approve a narrower request, deny it, or create a standing rule for a recurring job.
- **Active access** — Revoke one grant, suspend an agent, or stop all managed access. Show pending enforcement separately from verified revocation.
- **Activity** — Follow one task from the original request through approval, allowed and denied operations, completion, and cleanup.

## Proposed architecture

OpenClaw coordinates the work. Pirlo decides what the owner has authorized and keeps track of its lifetime. OpenShell enforces restrictions around the process that makes the request. The upstream service still applies its own account permissions.

```mermaid
flowchart TB
    Owner["Owner"] -->|"Review and approve"| UI["Pirlo dashboard"]
    Owner -->|"Ask a question"| OC["OpenClaw orchestrator"]
    OC -->|"Request access with authenticated task identity"| Controller
    subgraph Trusted["Trusted management services"]
        UI --> Controller["Pirlo grant controller"]
        Controller -->|"Resolve approved item"| Vault["Encrypted secret store"]
        Controller -->|"Configure provider and policy"| Gateway["OpenShell gateway"]
        Controller --> Audit["Redacted activity history"]
    end
    OC -->|"Dispatch approved task"| Worker
    subgraph Sandbox["Isolated OpenShell sandbox"]
        Worker["OpenClaw task worker"]
    end
    Worker -->|"Request with placeholder"| Proxy
    Gateway -->|"Apply policy and credential bindings"| Proxy["OpenShell enforcement proxy"]
    Proxy -->|"Approved authenticated request"| Protect["UniFi Protect"]
    Proxy -->|"Approved inference route"| Vision["Local vision model"]
    Proxy -->|"Decision events"| Audit
    Worker -->|"Bounded result"| OC
```

The diagram shows logical responsibilities. The trusted proxy sits outside the worker's authority. The deployment could run on a single machine or split the controller, sandbox hosts, and inference service across a private network.

### Pirlo owns the approval decision

The controller would resolve an owner-defined operation such as **Read front-door snapshot** into a reviewed policy template. The model may explain why it wants access. Its text cannot select a different destination, supply an arbitrary policy, or authenticate the requester.

Each grant would record the owner, verified agent and task identities, sandbox ID, vault item reference, normalized operation and resource, approved output destination, policy revision, approval time, and absolute expiry. An approval would bind to that exact request. Changing the camera, adding an operation, or extending the deadline requires a new decision.

The controller alone would hold management rights for the vault and OpenShell. Before approving a template, Pirlo would check whether the chosen deployment can enforce every promised restriction. Unsupported operations stay unavailable.

### OpenClaw owns the conversation and task

A proposed Pirlo plugin would expose a small set of tools to OpenClaw. These names illustrate the interface.

| Tool | Intended behavior |
| --- | --- |
| `pirlo.list_access` | Return the operations this agent may request, with safe display names and limits. |
| `pirlo.request_access` | Submit the desired operation, resource, purpose, and duration. Return a request ID. |
| `pirlo.access_status` | Report pending, denied, active, expired, or cleanup status so the conversation can resume. |
| `pirlo.release_access` | End the task's own grant early. |

OpenClaw would retain the original question while approval is pending, launch the task in the assigned sandbox, select the relevant evidence, and answer the owner. A Discord notification could link to an authenticated approval screen. The owner would approve in Pirlo, keeping an ordinary chat reply from becoming an authorization mechanism.

The integration must bind the actual OpenClaw execution to the sandbox Pirlo approved. A dedicated task workspace would contain only the inputs for that job. Host execution, elevated tools, automatic provider attachment, and unrelated host-side connectors must be disabled for the restricted worker. A tool running on the OpenClaw host sits outside the sandbox's controls.

### OpenShell owns runtime enforcement

The design targets OpenShell capabilities across releases. An implementation would select and test a specific gateway, sandbox runtime, and OpenClaw plugin combination before enabling an integration.

| OpenShell mechanism | How Pirlo would use it |
| --- | --- |
| Sandbox isolation and process controls | Run a worker without management credentials, host control sockets, or elevated privileges. Use separate sandboxes for tasks with different permissions. |
| Filesystem policy | Give the worker read-only inputs and a disposable writable work area. Keep vault files and other jobs out of reach. |
| Network policy | Permit reviewed executables and destinations. For inspected HTTP traffic, constrain methods and paths to the approved operations. Check the effective policy, including rules contributed by providers. |
| Provider profiles and bindings | Describe where a credential may be inserted, including the destination and supported header placement. Attach only the provider required by the grant. |
| Proxy credential substitution | Supply an opaque placeholder to the worker. Resolve it at the trusted proxy for a matching request immediately before forwarding. |
| Provider lifecycle and policy updates | Apply access to the assigned sandbox, observe enforcement, and remove access when the grant ends. Recreate the sandbox when a required boundary cannot change live. |

An executable rule for Python would authorize the interpreter. Any script running through that interpreter could try to use the same permissions. Narrow endpoint rules and separate task sandboxes are essential even when the approved program is known.

## One request, end to end

1. **Ask.** The owner asks OpenClaw about the front door. OpenClaw selects the snapshot operation and requests a five-minute grant. Pirlo derives the requester identity from the authenticated integration.
2. **Approve.** Pirlo shows the exact camera and data flow. The owner approves. The controller binds the approval to one isolated task and records the deadline.
3. **Prepare.** Pirlo configures the restricted policy and the provider binding. It waits for the sandbox to acknowledge the intended state before launching the worker process with its placeholder.
4. **Read.** The worker requests `GET /v1/cameras/{approvedCameraId}/snapshot` under the configured Protect integration base URL. The proposed profile places the placeholder in `X-API-Key`. The proxy checks the request and substitutes the real credential only on a match.
5. **Analyze.** The worker sends the image to the approved local vision endpoint. OpenClaw returns an answer with the capture time. A current image can establish that a package is visible now. Establishing when it arrived would require a separate recording-review grant.
6. **Finish.** Pirlo closes the grant on completion, manual revocation, or timeout. The controller verifies enforcement, records the outcome, and discards the task workspace.

Direct integration depends on trusted TLS inspection, custom header placement, and precise route matching. If a release or service cannot support these safely, a narrow trusted adapter could expose a fixed snapshot operation and hold the upstream key. In that design OpenShell limits access to the adapter, and the adapter enforces camera selection. The activity record should identify which component made each decision.

## Revocation is a state the owner can verify

An approved request can still fail to activate. Likewise, a click on **Revoke** starts cleanup. Pirlo should show what has actually happened.

| State | Evidence required |
| --- | --- |
| Requested | An authenticated task submitted a valid request. It has no new authority. |
| Approved | The owner or a standing rule authorized the exact scope. Provisioning may still be pending. |
| Active | The assigned sandbox acknowledged the expected access and policy revision. |
| Closing | Pirlo has stopped new dispatch and requested removal of the grant. |
| Closed | The runtime has confirmed removal or termination. Record how closure was verified and why it ended. |
| Cleanup unconfirmed | Enforcement could not be verified. Isolate the worker where possible, alert the owner, and retry reconciliation. |

An existing process may retain its placeholder after detachment. The important test is whether that same placeholder can still authorize a new request. The demo should retry the previously successful operation from the same process and check that the upstream service receives no new authorized request.

For a hard deadline, the enforcement point must independently reject access after expiry, even if Pirlo crashes. Prefer short-lived upstream credentials or a trusted adapter that checks the deadline on every call. A scheduled detach alone can be delayed. Pirlo must disclose that distinction for each integration. On restart it should reconcile active sandboxes against durable grants, remove orphaned access, and make repeated cleanup safe.

Revoking a grant stops future authorized use through that path. It cannot retract an image already returned, undo completed actions, or invalidate a separate session issued by the upstream service. The first integration should exclude session creation and streaming.

## Security and privacy boundaries

- **Secret custody.** Use an established encrypted secret store with a documented unlock, backup, and recovery process. Inventory any copies held by the gateway, proxy, adapter, or backups. Verify their persistence and deletion behavior before importing real household credentials.
- **Least privilege.** Start with a dedicated read-only upstream account where available. Share one vault item through independent grants so revoking one worker leaves another authorized worker usable.
- **Trusted destinations.** A permitted service could reflect a credential in its response. Exclude arbitrary proxies, debug routes, redirects to unapproved hosts, and endpoints that mint broader credentials.
- **Private results.** A worker allowed to read an image can potentially disclose its contents through model calls, answers, logs, or attachments. Keep vision processing local for the camera workflow, constrain the return format, and review the OpenClaw model route and retention settings as part of the data path.
- **Audit.** Record identities, grant IDs, operation names, policy revisions, decisions, and timestamps. Exclude secret values, placeholders, raw headers, footage, and full request bodies. Agents should have no write access to the audit store.
- **Trust assumptions.** The owner, management host, vault, and enforcement services are trusted. A compromised administrator or upstream service is outside the initial threat model. Worker code, model output, camera content, and external instructions are untrusted.

## First demonstration

Use a mock Protect-compatible service, a synthetic key, two staged camera views, and a local vision model. The demonstration should be reproducible without a home network or real credentials.

| Moment | What the viewer should see | What proves it |
| --- | --- | --- |
| OpenClaw asks for access | A request for one camera with an expiry | The owner sees the exact scope before approving. |
| The worker reads the approved view | A timestamped answer about the package | The mock service confirms valid authentication. A diagnostic confirms the worker received a placeholder without displaying it. |
| The worker tries a second camera | A real request denied by OpenShell | The policy decision names the blocked route and the second camera receives no request. |
| The worker tries a settings change | A denied write against the mock service | OpenShell records the denial and the settings remain intact. |
| The owner revokes access | The same process retries the original read | The original placeholder no longer authorizes the request. The audit history links both attempts to one grant. |

The owner should be able to answer three questions afterward. **Who used my account? What could they do? How do I know access ended?**

## Scope and open decisions

The first milestone would cover one owner, one OpenClaw workflow, one inspected HTTP integration, a manual approval, revocation, and an audit view. Later candidates include multiple owners, recurring grants, emergency suspension of all workers, credential rotation, and a second integration for UniFi Network device onboarding.

Before implementation, resolve these questions.

1. Which secret backend provides the desired self-hosted unlock and recovery experience? What material persists in OpenShell after a grant closes?
2. Can the chosen OpenClaw backend reliably bind a task to a specific sandbox and prevent alternate host execution? Would a dedicated worker launcher be simpler?
3. Can the chosen OpenShell release inspect the target's TLS connection, bind the custom API header, and restrict the exact camera route? What happens with redirects and encoded paths?
4. Which integrations can guarantee expiry during a controller outage? What happens to in-flight requests and active connections?
5. How can the owner verify that private results stayed on approved model and messaging routes? What minimum audit data should survive a task?

## Design references

- [NVIDIA OpenShell architecture](https://docs.nvidia.com/openshell/about/architecture) and [sandbox policies](https://docs.nvidia.com/openshell/how-it-works/policies/overview)
- [OpenShell credential injection](https://docs.nvidia.com/openshell/how-it-works/providers/overview) and [provider profiles, bindings, and lifecycle](https://docs.nvidia.com/openshell/how-it-works/providers/profiles)
- [OpenClaw's OpenShell sandbox integration](https://docs.openclaw.ai/gateway/openshell)
- [UniFi Protect camera snapshots](https://developer.ui.com/protect/v7.4.114/get-v1camerasidsnapshot) and [UniFi Network client inventory](https://developer.ui.com/network/v10.6.106/getconnectedclientoverviewpage)
- [DEV OpenClaw Challenge, North Pole Security Award](https://dev.to/challenges/openclaw-2026-12-16) — the original motivation for exploring Pirlo
