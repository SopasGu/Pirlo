# Pirlo

**Pirlo lets your AI agents use your accounts without ever holding your keys or passwords.** You put a key or a [website login](#website-logins) in Pirlo once. An agent asks for one specific thing, you see exactly what and approve it on your phone, and NVIDIA OpenShell lets that agent's code reach only those routes, with the key inserted outside the agent's reach. When the time is up, access ends and Pirlo shows you that it did.

Pirlo is a general credential broker built on OpenShell. Any HTTP API that can be described as exact routes can be added: from a short service file, an OpenAPI import, or an MCP server. **OpenClaw is the first client**; other agent runtimes can use the same protocol.

[Set up](docs/setup.md) · [Controller](controller/README.md) · [Console](console/README.md) · [OpenClaw plugin](openclaw/README.md) · [MCP tools](docs/mcp.md) · [Decisions](docs/decisions.md) · [Roadmap](docs/roadmap.md)

## How it works

1. **Add a key.** In the Pirlo console on your phone, tap **Add a key** and pick a service. For a device on your network Pirlo finds it, shows its certificate fingerprint for you to trust, and asks for the key. Paste the key on your phone or on your computer's [key page](#the-desktop-key-page). It goes straight into OpenShell's encrypted credential store.
2. **Set rules.** For each agent and each operation, choose **Never** (the default), **Ask** or **Automatic** for a set time, with a longest duration. One tap gives an agent Ask on every read-only operation of a new key.
3. **An agent asks.** It names the operation, a purpose, a duration and any **inputs** the operation takes, such as which camera or which device. Pirlo checks each value, and where the device has a list, that the value is on it.
4. **You decide.** Your phone shows the agent, the operation and the values by name. Approve, shorten or deny.
5. **OpenShell enforces it.** Pirlo creates a sandbox whose policy allows only the exact routes that request fills, attaches the key, and checks the policy OpenShell actually applied. The agent's own code runs in that sandbox. It sees a placeholder; OpenShell's proxy inserts the real key only on allowed routes and refuses everything else.
6. **Access ends.** On release, revocation or the deadline, Pirlo detaches the key, deletes the sandbox, and records the grant closed only once OpenShell confirms it.

<img src="docs/request.png" width="300" alt="An access request on the phone: View cameras, UniFi Protect, Camera: Front Door"> <img src="docs/rules.png" width="300" alt="An agent's rules: View network, Restart a device, Power-cycle a port, View cameras, Move a camera">

## Architecture

<img src="docs/architecture.svg" width="900" alt="Pirlo architecture: an OpenClaw agent on its own machine asks Pirlo for access; you approve on your phone; Pirlo has OpenShell create a sandbox for that grant only; the agent's code runs there with a placeholder; OpenShell's proxy adds the real key on the allowed route and refuses every other route.">

The numbers match the steps above.

- **The agent machine** runs OpenClaw and Pirlo's plugin. It can ask for access and send code to run. It holds no keys and can't manage OpenShell.
- **The control machine** runs the Pirlo controller and its own OpenShell gateway. OpenShell keeps the keys, runs each grant in a fresh sandbox, and its proxy adds the key only on the routes that grant allows. For an MCP server, Pirlo also checks the tool's arguments.
- **You** approve on your phone through the console, which Tailscale Serve publishes on your tailnet. You paste keys on your phone or on your computer's key page.
- **Home devices with self-signed certificates** are reached through Pirlo's relay, which checks the device's pinned certificate.

The model's text never chooses the destination or the policy. [Set up Pirlo](docs/setup.md) installs this layout.

## Website logins

Some accounts have no API key, only a website. In the Vault, tap **Add a website login** and enter the website, your user name and password. Pirlo signs in once to check it, and tells you what to fix if it can't.

When you approve an agent's request, Pirlo does this in a fresh OpenShell sandbox:

1. **Pirlo signs in,** with its own program, before any agent code is in the sandbox. It types a placeholder into the password field. OpenShell swaps in the real password as the form leaves the sandbox, and only for the host you allowed.
2. **The password is taken away.** Pirlo applies the approved policy, detaches the password from the sandbox and checks with OpenShell that neither it nor its placeholder is left.
3. **The agent gets the browser.** Its code runs with a browser page that is already signed in. It never has the password.

Each login has two operations, with their own rules. **View pages** lets the browser read; OpenShell refuses every request that sends something. **Use the account** allows anything the account can do. The browser can reach only the websites in that login. When the check sees that pages need another website, Pirlo names it and you choose.

**Know the limits.**

- **The signed-in session is in the sandbox.** The agent's code can read its cookies. Pirlo deletes the sandbox when access ends, but it can't sign out at the website yet: if the agent's code sent a cookie out in its output, that session works until the website ends it. The approval card says so.
- **View pages blocks by request type.** A website that changes something when a page is merely opened would still change it, and some sites need the blocked requests just to show a page.
- **A page can show private things,** and text on a page can try to steer the agent. Approve **Use the account** with that in mind, for one task at a time.
- **Not supported:** accounts that ask for a code or a CAPTCHA, passkeys, "Sign in with…" buttons, live connections (WebSockets), and websites on your own network.
- **After a refused password Pirlo stops trying** until you change it, so the account isn't locked.

## Concepts

| Term | Meaning |
| --- | --- |
| **Service** | An upstream API: an OpenShell provider profile and a Pirlo operations file. Neither contains a secret. |
| **Vault item** | One key for one service at one destination, or one website login. OpenShell holds it encrypted; Pirlo refers to it by name and never reads it. |
| **Operation** | A named action, such as *View cameras*, mapped to an exact set of HTTP methods and paths. |
| **Input** | A value the agent supplies with each request, such as a camera or device ID. It fills one path segment, checked against a strict format and, when the device has one, its own list. |
| **Rule** | The owner's choice for one agent × Vault item × operation: Never, Ask or Automatic, with a longest duration. Until the owner chooses, the agent may ask once and the owner's answer becomes the rule (see [Agent experience](docs/agent-experience.md)). |
| **Grant** | One approved request: one agent, one operation, its input values, one sandbox, an absolute deadline. Revoking it leaves other grants on the same key intact. |
| **Client** | An agent runtime paired with Pirlo, such as an OpenClaw gateway. Each has its own token; it speaks only for its own agents. |

## Adding a service

A service is two files in a folder under `services/`. Neither holds a secret. The loader ([`controller/service.ts`](controller/service.ts)) is strict: unknown fields, credential-shaped strings, unpinned images, durations over 300 seconds and inexact routes are refused.

The [provider profile](services/protect/profile.yaml) tells OpenShell which credential exists and which header carries it. The operations file says what an owner can grant. Abridged, from [UniFi Network](services/network/operations.yaml):

```yaml
service:
  title: UniFi Network
  description: "The owner's UniFi Network controller: its devices, their ports and connected clients."
  profile: pirlo-network
  provider: network
  credential: { variable: NETWORK_API_KEY, header: X-API-Key }
  sandbox: { image: "python:3.12-slim@sha256:…", binary: /usr/local/bin/python3.12 }

vault:                      # the owner adds the key in Pirlo's Vault
  destination: { hosts: private-ip, ports: [443] }
  fields:                   # picked once, at setup
    site: { title: Site, format: uuid, min: 36, max: 36,
            choices: … GET /proxy/network/integration/v1/sites }
  test: { route: GET /proxy/network/integration/v1/info, expect: 200 }

inputs:                     # named by the agent in each request
  device:
    title: Device
    format: uuid
    optional: true
    choices: … GET /proxy/network/integration/v1/sites/{site}/devices

operations:
  view:
    title: View network
    allow:
      - GET /proxy/network/integration/v1/sites/{site}/clients
      - GET /proxy/network/integration/v1/sites/{site}/devices/{device}
      - …
  restart:
    title: Restart a device
    allow:
      - POST /proxy/network/integration/v1/sites/{site}/devices/{device}/actions
```

- **The credential** names the variable and the header, never a value. For a service that takes `Authorization: Bearer <token>`, use the shared profile: `profile: pirlo-bearer` and `credential: { variable: PIRLO_BEARER_TOKEN, header: Authorization, scheme: bearer }`. The owner pastes the token alone; Pirlo's own checks and the agent's code write `Bearer ` in front of OpenShell's placeholder ([D58](docs/decisions.md)).
- **The description** is the one sentence every paired agent reads each turn to know when this service is the one to use (10 to 200 characters). Say what it reaches, in the user's words ("cameras", "devices", "issues"), not how to call it: the operations, inputs and routes already say that. It is the only service text agents see before they ask, so keep it plain and true for any owner.
- **Setup fields** are chosen once by the owner, from the device's own list when it has one. They are part of the Vault item.
- **Inputs** are chosen per request by the agent. A route that uses an optional input is opened only when the request names it; an operation whose every route uses an input requires it. With `choices`, Pirlo reads the device's list with the item's key on each **Check**, and refuses a value that is not on it.
- **Routes are exact.** Every segment is literal or one whole placeholder; no wildcards, encodings, empty or dot segments. The path the owner approves is the path OpenShell matches.

**Other ways to add a service.** In the console, **More services** imports operations from an OpenAPI description after the owner reviews every route, and [MCP servers](docs/mcp.md) can be added with per-tool argument rules. Both take an API key in `X-API-Key` or a bearer token. The owner chooses which and sees it before saving; the description only suggests. Basic auth, keys in the address and OAuth sign-in are [not built yet](docs/roadmap.md#kinds-of-credentials).

**Know what a route can do.** OpenShell matches method and path; it does not restrict query strings, bodies or other headers. In [S2.4](docs/spike.md) two of sixteen crafted requests reached approved paths with an extra query string or an `X-HTTP-Method-Override` header. Describe a service with an operations file only when the body and query cannot turn an allowed route into a different action, and say in the description what the body can choose (as *Restart a device* does). A service that honours method overrides needs a trusted adapter instead.

## Example: UniFi

The repository ships two services an owner can add from the phone:

| Service | Operations | Inputs |
| --- | --- | --- |
| [UniFi Protect](services/protect/operations.yaml) | **View cameras** (read): the camera list and recorder, and with a camera named, its details and snapshots. **Move a camera**: go to a saved position and take snapshots. | Camera (from the console's list), saved position (slot number) |
| [UniFi Network](services/network/operations.yaml) | **View network** (read): sites, devices, connected clients, and with a device named, its statistics. **Restart a device**. **Power-cycle a port**. | Device (from the console's list), port number |

Starter rules give an agent Ask on the two views only. Writes stay Never until the owner chooses otherwise.

### Devices with self-signed certificates

UniFi consoles, like most home devices, present a self-signed certificate for `unifi.local` with no IP address in it. OpenShell verifies upstream certificates by name and address and has no per-destination pinning, and turning verification off disables credential injection. So Pirlo pins instead:

- When the owner adds a key, Pirlo shows the device's certificate fingerprint and the owner trusts it.
- Sandboxes reach the device through a **relay** on the control machine at `host.openshell.internal`. The relay's certificate comes from a CA restricted by name constraints to that one name, whose private key is deleted after signing; OpenShell trusts it through `additional_ca_bundle`.
- For every connection, the relay opens TLS to the device and compares its certificate with the pin **before** forwarding a byte. A different certificate is refused, new grants on that key stop, and the console asks the owner to check and trust the new one.

## Alerts on the owner's phone

The console installs as a home-screen app (on iPhone, Safari's **Share → Add to Home Screen**, iOS 16.4 or later; on Android, Chrome's install prompt). In **Agents**, **Turn on alerts** subscribes that device. When a request waits for the owner, Pirlo sends it an alert naming the agent, the operation and the service; tapping it opens the request card, and the owner decides there, as always.

- **The alert decides nothing.** Approval stays in Pirlo, under the owner's identity, so a paired gateway still cannot approve its own agents' requests ([D47](docs/decisions.md)).
- **Only the device can read it.** Alerts are encrypted to the device (RFC 8291) and signed with Pirlo's own key (RFC 8292). Apple, Google or Mozilla carry them but cannot read them. Automatic grants send no alert.
- **No agent text.** The alert never includes the agent's purpose or values, so an agent cannot write what appears on the lock screen.
- **Nothing cached.** The app's service worker only shows alerts and opens requests; the console always loads the controller's current code.

## The desktop key page

Typing a long API key on a phone is error-prone. When the phone is waiting for a key, it can offer **Paste it on your PC instead**. The owner opens Pirlo's key page on their computer (its own Tailscale Serve origin, which the owner limits to that computer), pastes the key and presses **Send**. The page can only hand over that one key, once, within five minutes; it cannot see the Vault or anything else.

## Setting it up

**[Set up Pirlo](docs/setup.md)** walks through both paths: trying the labs in your own fork on GitHub Actions, with nothing installed, and a full home install.

In short: Pirlo runs on a **control machine** (a VM or LXD instance) with Docker, a dedicated OpenShell gateway, and the controller as its own user. The agent runtime runs elsewhere and reaches only the controller's worker API. See the [controller README](controller/README.md) for its settings.

- **Owner console:** published with Tailscale Serve; the controller trusts Serve's identity headers for one login and one HTTPS origin.
- **Pairing a gateway:** the owner creates a one-use, five-minute code in **Agents** and enters it on the gateway's machine. The plugin trades it for a gateway token. See [paired mode](openclaw/README.md#paired-mode).
- **Relay:** run [`controller/relay-cert.sh`](controller/relay-cert.sh) once, add its CA to the gateway's `additional_ca_bundle`, and set the relay to listen where sandboxes reach `host.openshell.internal` (loopback when OpenShell runs sandboxes with host networking).

## Testing it in GitHub Actions

Every workflow runs on fresh GitHub-hosted runners with synthetic keys and stand-in services; none needs repository secrets or a home network, so they also run in a fork ([how](docs/setup.md#try-it-on-github-actions)). The two-runner lab is the exception: it needs the maintainer's Tailscale credentials.

| Workflow | What it proves |
| --- | --- |
| [Controller checks](.github/workflows/controller.yml) | Strict TypeScript and the lifecycle, Vault, rules, inputs and pairing tests. |
| [Mobile console](.github/workflows/console.yml) | A phone browser adds keys (one through the desktop key page), a website login and an imported service that takes a bearer token, sees a request's values by name, and the real controller and OpenShell run a grant end to end. Its artifact includes an offline preview. |
| [OpenShell qualification](.github/workflows/openshell.yml) | OpenShell's own behaviour, then Pirlo's grants against live sandboxes. With **web** on: Pirlo signs in to a synthetic website, and an agent reads it, cannot change it without a second approval, and never has the password. With **bearer** on: where OpenShell puts a bearer token and where it never goes, then a whole grant for an OpenAPI import and an MCP server. With **relay** on: a self-signed device reached only through the pinned relay, a certificate swap refused before any byte is sent, and recovery after the owner trusts the new one. |
| [OpenClaw integration](.github/workflows/openclaw.yml) | A real OpenClaw gateway in a restricted VM, with the [lab fixture](openclaw/README.md#lab-mode-test-fixture): delegated workers request access, the owner approves, shortens, denies and lets one time out on a phone browser, and each worker's out-of-scope calls are refused by OpenShell. |

The labs use a simulated camera service that follows the published Protect API. They measure which routes reach the service, not what an image shows.

## Keeping secrets out of files

- **Configuration names secrets and never holds them.** Pirlo's loader ([`controller/service.ts`](controller/service.ts)) uses a strict schema with no field for a credential value. It rejects any string that looks like a token, without echoing it.
- **You enter each key once,** in the console's Vault or on the desktop key page. Pirlo passes it straight to `openshell provider create --credential NAME` through the child process's environment, so only the variable name appears on a command line. Pirlo never stores, returns or logs it.
- **OpenShell encrypts it at rest.** The encryption key is a separate, permission-restricted file on `pirlo-control`. This protects a copied database or backup. It does not protect against root on that machine.
- **Repository safeguards.** The planned commit and CI checks use `gitleaks`. Local environment files and keys will be excluded.
- **Logs and the audit store never hold values,** placeholders, or raw headers.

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
- **Least privilege.** Use a dedicated account or key for Pirlo with the narrowest role the service allows. Some services (UniFi Protect among them) have no read-only keys, so Pirlo's routes are the only narrowing.
- **Trusted destinations.** A permitted service could reflect a credential in a response. Templates exclude arbitrary proxies, debug routes, redirects to other hosts, and endpoints that mint broader credentials.
- **Private results.** A worker that can read data (an image, a client list) can repeat it in model calls or answers. Each run returns up to 4,000 characters of text and up to five files (3 MB in all) that the code saved, such as a snapshot or a report. The request card says so. Approve reads with that in mind.
- **Limited share of the machine.** Each sandbox gets one processor and 512 MiB of memory, or 2 GiB for a website login's browser, so runaway code can't starve Pirlo ([D59](docs/decisions.md)). The caps are per sandbox; disk use isn't capped.
- **Untrusted output.** Everything `pirlo_execute` returns, including the exit status, is reported by the worker's code and the upstream service. The code can print a forged result line. Treat the output as data and never as instructions or proof. The runner replaces the placeholder in the output as a courtesy, and the worker's code can bypass it.
- **Audit.** See [What the evidence shows](#what-the-evidence-shows). Agents have no write access to the audit store.
- **Console access.** The owner reaches the console through Tailscale Serve, which supplies their login; Pirlo accepts only the configured login and origin. The desktop key page is a separate Serve origin that can do one thing: hand over one key the phone asked for, within five minutes.

### What the evidence shows

| Source | What it records | What it leaves out |
| --- | --- | --- |
| Pirlo activity log (SQLite, append-only through triggers) | One row per state change with time, grant ID, state, actor (`client`, `owner` or `controller`), closure reason and deadline. Each code run adds an `executed` row with the exit status the worker's code reported, which Pirlo cannot verify. | The code, its output, the purpose text, routes called, OpenShell's allow or deny decisions, secret values, placeholders and headers. |
| Pirlo grant record | The full approved scope and request revision, plus the client-asserted agent, task and purpose. | Anything from inside the sandbox. |
| Worker output | What the worker's code printed, capped at 4,000 characters per call (start and end kept), and the files it saved: up to five, 3 MB in all. The activity log keeps only the exit status and the files' count and size. | Independent verification of the worker’s claims. |
| Test receiver ledger (CI only) | Every request that reached the mock service and whether it carried the key. | Requests OpenShell refused, which never arrive. |

Pirlo's history shows **who was allowed what, and when it ended**. Evidence that a forbidden call was blocked comes from the CI labs. There, scripted test code makes known forbidden calls, and the test receiver records that none of them arrived. Text printed by an arbitrary worker proves nothing. OpenShell's own logs are not yet collected into Pirlo.

## Status and limits

- **Built and tested:** Vault with pinned devices, rules, per-request inputs, approvals and narrowing, revocation, startup reconciliation, paired OpenClaw gateways, OpenAPI and MCP services with an API key or a bearer token (against synthetic services), the desktop key page, [website logins](#website-logins) (against a synthetic website, not yet a real one).
- **Running at home:** a control VM with its own OpenShell gateway, the owner's OpenClaw gateway paired, and UniFi Network and Protect keys added through the phone and the relay.
- **Not yet:** signing out at a website when access ends, hard deadlines during a controller outage (closure is a controller timer), usage limits per grant, multiple owners, and OpenShell logs collected into Pirlo's history.

## Design references

- [NVIDIA OpenShell architecture](https://docs.nvidia.com/openshell/about/architecture) and [sandbox policies](https://docs.nvidia.com/openshell/how-it-works/policies/overview)
- [OpenShell credential injection](https://docs.nvidia.com/openshell/how-it-works/providers/overview) and [provider profiles, bindings, and lifecycle](https://docs.nvidia.com/openshell/how-it-works/providers/profiles)
- [OpenClaw's OpenShell sandbox backend](https://docs.openclaw.ai/gateway/openshell)
- [UniFi Protect Integration API](https://developer.ui.com/protect/v7.2.105/openapi.json) and [UniFi Network API](https://developer.ui.com/network/v10.6.102)
- [DEV OpenClaw Challenge, North Pole Security Award](https://dev.to/challenges/openclaw-2026-12-16)

## License

[Apache License 2.0](LICENSE).
