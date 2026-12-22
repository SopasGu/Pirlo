# Pirlo grant controller

The controller decides what agents may do and tracks every grant: the Vault, the owner's rules, requests and approvals, OpenShell sandboxes and policies, the device relay, and the history. It needs one pinned dependency, the `yaml` parser: run `npm ci --prefix controller` first. It has no route for credential export, shell commands, user-provided policies or arbitrary URLs.

## Settings for a real deployment

Run `node controller/server.ts` as its own user with the OpenShell CLI configured for a dedicated gateway.

| Setting | Purpose |
| --- | --- |
| `PIRLO_DB` | The SQLite file. One controller owns it. |
| `PIRLO_PAIRED=1` | Paired mode: agent runtimes pair with a one-use code and act under the owner's rules. |
| `PIRLO_SERVICES` | Comma-separated operations files, such as `services/protect/operations.yaml,services/network/operations.yaml`. |
| `PIRLO_OWNER_SOCKET`, `PIRLO_OWNER_LOGIN`, `PIRLO_OWNER_ORIGIN` | The owner console behind Tailscale Serve. See [Owner identity](#owner-identity). |
| `PIRLO_DROP_SOCKET`, `PIRLO_DROP_ORIGIN` | Optional desktop key page: its own socket and its own HTTPS origin, never the owner's. |
| `PIRLO_RELAY_LISTEN`, `PIRLO_RELAY_PORTS` | Optional relay for pinned devices: the IPv4 address sandboxes reach `host.openshell.internal` at (127.0.0.1 when OpenShell runs sandboxes with host networking) and a port range such as `18800-18819`, one port per pinned item. |
| `PIRLO_PUSH_CONTACT` | Optional contact sent to push services in each signed alert, as they require (`mailto:` or `https:`). Defaults to the project's page; it should not identify the owner. |
| `PIRLO_RELAY_CERT`, `PIRLO_RELAY_KEY` | The relay's certificate and key from [`relay-cert.sh`](relay-cert.sh). Add its CA to the gateway's `additional_ca_bundle`. |

A paired gateway calls `GET /v1/access` for what its agent may request (with each operation's inputs and, for listed inputs, the device's options) and `POST /v1/grants` with `operation`, `resource`, `purpose`, `seconds` and `values`. A value in the wrong format is refused with 400, and one not on the device's list with 422; the body's `reason` names the input and the rule it broke, without repeating what was sent. An input may also take a list of up to 20 values (repeats are dropped, and a list of one is that value), or `"*"` for any value: on a listed input that is the whole list, and otherwise one path segment (`?*`). Such a request always waits for the owner, even under an Automatic rule, and a grant opens at most 64 routes. An operation set to Never is refused with 403. One the owner has not decided yet is accepted as a first request while `POST /v1/settings/first-ask` (`{"on": true}`, the default) allows it; a second first request for the same operation while one waits gets 429.

The owner's alert devices: `GET /v1/push` returns Pirlo's public signing key and the number of devices; `POST /v1/push/subscribe` takes a browser subscription's `endpoint` and `keys`; `POST /v1/push/unsubscribe` takes an `endpoint`; `POST /v1/push/test` sends a test alert. Only Apple, Google, Mozilla and Microsoft push endpoints are accepted, at most ten devices, and a device the push service reports gone is removed. These routes are owner-only.

The lab settings below (`PIRLO_SERVICE`, `PIRLO_FRONT_TOKEN`, `PIRLO_STATUS_TOKEN`, a token-mode owner) run the CI labs against the simulated camera in [`services/protect-mock`](../services/protect-mock/operations.yaml).

## Run remotely

1. Open [OpenShell qualification](https://github.com/SopasGu/Pirlo/actions/workflows/openshell.yml) and select the branch being evaluated. Use the pull request’s head branch before merge and `main` afterward.
2. Read the job summary for the sandbox results and the observed delay past expiry. The [integration harness](../tests/openshell/controller_lab.py) issues HTTP requests, launches trusted test workers and kills and restarts the controller.
3. [Controller checks](https://github.com/SopasGu/Pirlo/actions/workflows/controller.yml) type-checks the code and runs deterministic SQLite tests on pushes and pull requests. These use a fake clock and runtime to force faults.

The workflow supplies Node 24, the pinned sandbox image, a fresh mTLS gateway, a temporary SQLite database and random credentials. The controller uses Node's built-in TypeScript support and SQLite. The workflow installs TypeScript and Node declarations for type checking only. No home network, real camera, model or repository secret is required.

## Owner identity

The controller has two mutually exclusive owner modes. Choose one at startup. In both modes the client API uses bearer credentials on `127.0.0.1:18767` after recovery.

- **Local lab** uses a random 32-byte hex `PIRLO_OWNER_TOKEN`. The browser prompts for it and keeps it in memory until lock or reload.
- **Trusted proxy** omits `PIRLO_OWNER_TOKEN` entirely. Set all three values below. A missing value or a mixture of modes stops startup. In this mode the TCP listener serves workers only. An authenticated browser can open a grant link without pasting a token.

| Setting | Purpose |
| --- | --- |
| `PIRLO_OWNER_SOCKET` | Absolute Unix socket path in an existing private directory owned by the controller, such as `/run/pirlo/owner.sock` under a mode 0700 directory. |
| `PIRLO_OWNER_LOGIN` | Exact ASCII login of the single allowed owner, such as `owner@example.test`. |
| `PIRLO_OWNER_ORIGIN` | Canonical HTTPS origin without a trailing slash or path. Set this on the plugin as well so review links point to the right host. |

The intended proxy is [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) with an HTTPS listener and a Unix socket backend. Pirlo checks the login on every socket request. It expects [Serve’s Unix proxy headers](https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go), including `Host: localhost`, the original `X-Forwarded-Host` and an HTTPS `X-Forwarded-Proto`. API calls require a custom same-origin request header. Writes also require an exact Origin match. Serve must strip user-supplied identity headers. Anyone with access to the socket can impersonate the owner, so the proxy, controller account and host administrator are trusted. Never expose the socket to a worker or a shared group.

The [VM lab](../tests/vm/README.md) uses a certificate-backed test proxy. A home deployment runs behind real Tailscale Serve; the owner keeps every other device off the console with tailnet rules.

## API contract

Start `node controller/server.ts` with `PIRLO_DB`, the selected owner configuration and a distinct random 32-byte hex `PIRLO_CLIENT_TOKEN`. POST bodies must be JSON objects with the exact supported fields, up to 4,096 bytes. The execute route allows up to 49,216 bytes. That fits 8,192 UTF-16 code units of code even when every character needs a six-byte JSON escape.

| Caller | HTTP request | Behavior |
| --- | --- | --- |
| Both | `GET /v1/operations` | Read the service title, URL, header and credential variable name, and the operations from the service file. A worker sees only its own operation. |
| Client | `POST /v1/grants` | Request an operation. Repeating an identical task returns its original record. Changed input requires a fresh task ID. |
| Owner | `GET /v1/grants` | Review stored scope, client assertions, sandbox assignment, revision and deadlines. |
| Owner | `GET /v1/console` | Read the grants, activity, configured worker roles, operations and server time in one snapshot. The [console](../console/README.md) is served at `/console/`. |
| Both | `GET /v1/grants/{id}` | Poll the grant. Approval alone never authorizes dispatch. |
| Owner | `POST /v1/grants/{id}/decision` | Approve for the requested or shorter duration, or deny. The revision must match a pending request. For a first request, `"remember": "ask"` with approve keeps Ask for that operation, and `"remember": "never"` with deny stores Never. |
| Owner | `POST /v1/grants/{id}/revoke` | Submit `{}` to revoke. |
| Client | `POST /v1/grants/{id}/release` | Submit `{}` to finish the task. |
| Owner | `GET /v1/activity` | Read ordered state transitions with timestamp, grant ID, actor, deadline and closure reason, plus `executed` rows with the worker-reported exit status. OpenShell's allow and deny decisions stay out of it. |
| Assigned OpenClaw worker | `POST /v1/grants/{id}/execute` | Submit `{"code": "..."}` with up to 8,192 UTF-16 code units of Python (an emoji counts as two). Pirlo runs it in the grant's sandbox and returns `exit`, `output` (4,000 characters at most: the first thousand and the end when longer) and `truncated`, plus `files` when the code saved any in the folder named by `PIRLO_OUT`: up to five, 3 MB in all, each with `name`, `type` (from its bytes), `size` and base64 `data`. A malformed set returns no result. The sandbox has one processor and 512 MiB of memory, or 2 GiB for a website login ([D59](../docs/decisions.md)). The output, files and exit status are reported by untrusted code, and the caps apply per call. A second run while one is running on the same grant gets 423. The activity log records each run with that reported exit status, which Pirlo cannot verify. It omits the code, output and file contents, keeping only the files' count and size. |

The optional `PIRLO_FRONT_TOKEN` and `PIRLO_STATUS_TOKEN` enable the corresponding worker roles. Each must be a distinct random 32-byte hex value. Worker requests also carry an `X-Pirlo-Session` proof. Workers can only request their configured role and operation. Reading, releasing and executing a grant require the original role and session proof. The ordinary lab client cannot execute or access worker grants. The activity log records successful executions as `executed` events, without changing grant state.

A request for the front door might look like this.

```json
{"agent":"door-checker","task":"delivery-42","purpose":"Check for a parcel","operation":"front","seconds":180}
```

The owner reads the stored request and returns the revision from that response.

```json
{"decision":"approve","revision":"<revision from the request>","seconds":90}
```

`status` permits repeated inventory reads. `front` permits repeated moves to preset 1 and current snapshots in any order. The view can change. Both roles share a provider. Only OpenShell receives the synthetic API key. The test receiver also holds a copy to verify authentication.

## Vault

When the service file has a `vault` section (see `services/protect/operations.yaml`), the owner manages the key from the console's Vault view. These routes are owner-only. Other callers get 403, and a fixed-endpoint service returns 404.

| HTTP request | Behavior |
| --- | --- |
| `GET /v1/vault` | The adapter's destination rules and fields, the stored item without its OpenShell fingerprint, whether an action is running, and the Vault history. |
| `POST /v1/vault` | Add `{"host", "port", "fields", "key"}`. Pirlo validates the destination and fields against the adapter, refuses if a provider of that name already exists, and creates it. |
| `POST /v1/vault/{id}/test` | Start a probe. The result appears in the item and the history: `ok`, `key_rejected`, `denied`, `upstream_error`, `unexpected_status`, `tls`, `unreachable`, `changed_outside_pirlo`, `cleanup_unconfirmed` or `setup_failed`. |
| `POST /v1/vault/{id}/rotate` | Replace the key with `{"key"}`. Refused with 409 while a grant on it is live. Pending requests are denied with `credential_changed`. |
| `POST /v1/vault/{id}/remove` | Delete the OpenShell provider, confirm it is gone, then delete the record. Same 409 rule. |

**Website logins** are Vault items too, and `test`, `rotate` and `remove` work the same on them.

| HTTP request | Behavior |
| --- | --- |
| `POST /v1/logins` | Add `{"web": {"start", "user", "title"?, "signin"?, "hosts"?, "passwordHosts"?}, "password"}`. Addresses are `https://` with a host name. The password goes only to `passwordHosts`: the sign-in page's own host unless the owner names another. A 400 carries a `reason`. |
| `POST /v1/vault/{id}/login` | Change everything but the password with `{"web"}`. Same 409 rule as `rotate`. |

A login's check signs in and reports `ok`, `password_rejected`, `needs_code`, `no_form`, `unsupported_form`, `password_elsewhere` (with the `host`), `elsewhere`, `not_signed_in`, `tls`, `unreachable`, `upstream_error` or `setup_failed`, and in `refused` the hosts its pages asked for beyond the login's own. A grant that cannot sign in closes with `signin_` and that result as its reason. After `password_rejected`, new grants get 409 until the owner checks or changes the login. A password is 1 to 256 characters, any but control characters. [`browser.mjs`](browser.mjs) is the program that signs in and then runs the agent's JavaScript; [`web.ts`](web.ts) holds the policies for both ([D57](../docs/decisions.md)).

A key is 8 to 512 printable ASCII characters with no spaces. A bearer token may be up to 4,096, because signed tokens are longer; it is entered alone, and a pasted `Bearer …` is refused. Neither is ever stored, logged or returned. For a bearer service, the adapter in `GET /v1/vault` and the cell in `GET /v1/access` carry `"scheme": "bearer"`, and the caller writes `Bearer ` before the credential variable's value. A self-signed destination needs its certificate authority in the OpenShell gateway's `additional_ca_bundle` before the test can pass (decision D45).

## Lifecycle and limits

- A request times out after two minutes. Approval fixes a deadline 1–300 seconds from the decision, including provisioning. Times are Unix milliseconds. One SQLite writer records the state change and audit entry atomically. Activity excludes purpose and raw request bodies. The grant record contains client-supplied text, so keep secrets out of it.
- Each grant reserves a unique sandbox name. Pirlo creates the sandbox only on approval, attaches the endpointless provider, applies the explicit binding and checks the runtime ID, provider metadata, placeholder availability, effective rules and acknowledged policy hash and version. Only an unexpired, verified grant becomes `active`. The trusted test launcher retains gateway access. No agent receives an execution token yet.
- Closure unbinds and detaches, checks a fresh process for absence of the reference and destroys the sandbox. Destruction is also the fallback when detach fails. Pirlo waits for absence from gateway inventory before marking the grant closed. The next task receives a fresh sandbox. The separate baseline test exercises an existing process after detach.
- The timer runs once per second. **Access may outlive the deadline during an outage or slow cleanup.** Unverified cleanup stays visible in `cleanup_unconfirmed`, emits a diagnostic and retries. Startup rechecks active grants, keeps their original deadlines, and cleans up interrupted, expired, mismatched or orphaned sandboxes. Incomplete inventory or an orphan that cannot be removed blocks startup.
- Use a dedicated disposable workspace. Pirlo owns names matching `pirlo-` plus 13 lowercase hex digits, within the [19-character routing limit](https://docs.nvidia.com/nemoclaw/user-guide/deepagents/manage-sandboxes/operate-sandboxes/run-sandboxes). The lab assumes one gateway operator. Agent, task and purpose are client assertions. OpenClaw's plugin is trusted to map session identities. The tokens do not implement multi-user isolation or Tailscale identity.
- Pirlo checks effective policy at activation, startup and launcher dispatch. It does not continuously attest the gateway, verify the provider profile source against tampering, inspect every upstream request, or guarantee an exact expiry time. The activity table is append-only through SQLite triggers, with no protection against a database administrator. The lab has no real credential onboarding, live model or camera support.
