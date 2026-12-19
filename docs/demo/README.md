# Pirlo • Demo kit

This is a walkthrough of `feat/onboarding` at [5b0119f](https://github.com/SopasGu/Pirlo/tree/5b0119f). The paired integration rehearsal uses [835b167](https://github.com/SopasGu/Pirlo/commit/835b167), which changes only the test harness. These features may be ahead of main.

## Start here

1. Open **Pirlo.html** in a browser. Use the arrow keys or the page menu. Tap a screenshot to enlarge it and tap again to close it. **Pirlo.pdf** is the printable version. The numbered explanations and camera directions are editable in [chapters.txt](chapters.txt).
2. Open **Pirlo-preview.html** for an offline, interactive sample. Two fixed lab roles have pending requests. Deny one. Expand See details on the other, shorten the duration and approve. Tap the logo, check Active access, revoke, inspect Activity and choose Reset demo. No login or network is needed. This older fixed-role fixture demonstrates owner decisions only. The current paired onboarding flow is in the guide.
3. Read [VIDEO.md](VIDEO.md) for the shot list and spoken script. All 44 PNGs in [screens](screens/) use synthetic data. The two terminal captures format recorded results for clarity. [verified.txt](verified.txt) contains the corresponding CI excerpts, with timestamps and job prefixes removed.

| Guide pages | What to try |
| --- | --- |
| 1–7 | Follow a request, identify the trust boundaries, open the console and pair a gateway |
| 8–16 | Register a service, verify the destination, add and check a key, set agent rules |
| 17–23 | Decide, shorten, inspect, revoke, audit, rotate and remove |
| 24–28 | Follow all six OpenClaw tools, understand session cleanup and file delivery, try prompts |
| 29–33 | Import OpenAPI, review routes, remove a registration, understand MCP constraints |
| 34–35 | Compare the two workers’ results and plan the edit |

## Rehearse a working installation

Only run these steps on a dedicated test system. The portable guide and sample need no installation. Use a private account with Node 24 and a working, dedicated OpenShell gateway and Docker. A gateway administrator can operate outside Pirlo. Do not give its management credentials to the agent.

From the project root, check the selected gateway and sandbox inventory first. The following starts a fresh loopback lab with an empty catalog. The token file belongs to the owner. Use a private terminal and keep it out of the recording.

```bash
umask 077
openshell status
openshell sandbox list
npm ci --prefix controller --ignore-scripts --no-audit --no-fund
openshell profile import -f services/protect/profile.yaml
openshell profile import -f services/network/profile.yaml
openshell profile import -f services/openapi/profile.yaml
trial="$(mktemp -d "$HOME/pirlo-trial.XXXXXXXX")"
export PIRLO_DB="$trial/controller.db"
unset PIRLO_SERVICE PIRLO_SERVICES PIRLO_LISTEN PIRLO_OWNER_SOCKET PIRLO_OWNER_LOGIN PIRLO_OWNER_ORIGIN
export PIRLO_PAIRED=1 PIRLO_CATALOG_ONLY=1
export PIRLO_CLIENT_TOKEN="$(openssl rand -hex 32)"
export PIRLO_OWNER_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$PIRLO_OWNER_TOKEN" > "$trial/owner.token"
node controller/server.ts
```

Open `http://127.0.0.1:18767/console/` from a trusted local browser or private SSH forward. Unlock privately using the owner file. Register Protect via Vault → More services. To preload both adapters instead, unset `PIRLO_CATALOG_ONLY` and set `PIRLO_SERVICES=services/protect/operations.yaml,services/network/operations.yaml` before first launch with a fresh database.

**Phone and remote options.** Loopback does not require Tailscale. For a phone, replace token mode with the authenticated owner socket, exact login and HTTPS origin described in the [controller guide](https://github.com/SopasGu/Pirlo/blob/5b0119f/controller/README.md). Set the same owner origin on the plugin for review links. A separate desktop key page requires its own socket and HTTPS origin. Private-address discovery and a self-signed console may require the optional [pinned relay](https://github.com/SopasGu/Pirlo/blob/5b0119f/controller/relay.ts), a relay certificate and gateway trust configuration. The loopback example does not configure those. Verify a device fingerprint independently. Stop if trust cannot be established.

**Plugin.** Merge the following into an isolated OpenClaw profile, substituting the actual absolute path and preserving preexisting allowlists. Use a dedicated agent whose tool allowlist includes the plugin ID `pirlo`. Restrict unrelated network, browser, filesystem and shell tools. The optional `hooks.allowConversationAccess` switch belongs on the Pirlo entry beside `config`. Enable it only if you want per-turn service summaries.

```json
{
  "plugins": {
    "allow": ["pirlo"],
    "load": {"paths": ["/absolute/path/to/Pirlo/openclaw"]},
    "entries": {
      "pirlo": {"enabled": true, "config": {"mode": "paired", "gatewayName": "home"}}
    }
  }
}
```

In Agents, create a code and supply it privately via `PIRLO_PAIRING_CODE` to the first gateway start. Restart the test gateway, verify the name and enrolled agents, and remove the spent code. Keep the owner token and OpenShell CLI configuration off the agent. The plugin defaults to worker loopback. A remote worker may use `PIRLO_API=http://<tailnet-IPv4>:18767` with an appropriately restricted controller listener and proxy identity. The remote plugin accepts only the supported tailnet address form.

**First test.** Turn off undecided first requests if you want explicit rules only. Add a test key, verify Working, set View cameras to Ask and Move a camera to Never. Ask “Which cameras are offline? Names only.” Deny the first attempt. Ask explicitly again, approve and confirm closure. For a separate first-request test, enable the switch, leave one operation undecided and observe how Approve saves Ask. For a multi-step task, ask the agent to release access after its final call.

**Shutdown.** Confirm grants have closed. Check dedicated gateway inventory. Remove trial keys, revoke them at their issuer and unpair the test gateway. Review returned files, stop the test process, clear token variables and dispose of the private trial data. Disable temporary listeners and proxy routes. Never treat a pending cleanup alert as success.

## Evidence and reproduction

- The real browser console, controller and paired plugin were exercised locally. The OpenClaw host API, gateway runtime for OpenShell, push delivery, device discovery, identity proxy and camera responses were simulated in that phone rehearsal. Pairing was masked at capture. The desktop key field is shown blank. There is no capture of a personal OpenClaw session.
- The [paired integration](https://github.com/SopasGu/Pirlo/actions/runs/50542183173) used real OpenClaw and OpenShell with scripted model choices and a synthetic camera. The previous [run](https://github.com/SopasGu/Pirlo/actions/runs/50541954209) stopped at an outdated tool-set assertion. The corrected fixture recognizes six tools, disables undecided requests for the explicit-rules scenario, checks the current refusal field and prints verified results. The lab uses distinct roles with narrower operations than the native phone example.
- The [OpenShell agents lab](https://github.com/SopasGu/Pirlo/actions/runs/50541691223) verified imported Protect inventory, MCP checks, multiple services and phone registration. The guide uses the small inventory example locally and the real vendor schema in the lab. See [the MCP setup](https://github.com/SopasGu/Pirlo/blob/5b0119f/docs/mcp.md) and [the plugin reference](https://github.com/SopasGu/Pirlo/blob/5b0119f/openclaw/README.md). For this build, an undecided MCP operation can be requested if first requests are on.
- Reproduce in GitHub Actions using OpenClaw integration with paired on and isolated off on the demo branch. For OpenShell qualification, enable agents. For an offline preview from a checkout with controller dependencies installed, run `node tests/console/build.mjs` and open `artifacts/Pirlo-preview.html`. The phone test `node tests/console/onboard.cjs` needs Playwright Chromium and free loopback ports 18786–18788. Its server simulates hardware. The additional screenshots use the same UI with extra navigation and the plugin test host.
- To regenerate the walkthrough in the repository, run `python3 docs/demo/build.py` and open `docs/demo/Pirlo.html`. Print in Chromium with CSS page size and background graphics enabled for the PDF. The packaged files include both formats and the interactive sample.
