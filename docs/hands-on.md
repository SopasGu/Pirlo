# First hands-on trial

Use the [merged baseline](https://github.com/SopasGu/Pirlo/commit/e1985faaa8239525a06743106592dad134e78838) for the first UniFi checks. Test new connectors with synthetic data separately. Record the Git commit, OpenShell and OpenClaw versions and the console firmware version with each result. Keep addresses, tokens, footage and personal device names out of issue reports.

## Prepare the two sides

The previous model trial used a disposable VM, a nested guest, an automated owner and simulated cameras. Its scripts clean up their services. They do not install a persistent console. Do not run the disposable VM launcher on your everyday host.

- **Control** needs Node 24, an isolated OpenShell 0.1.12 gateway with Docker, a working CLI under the controller user and a private data directory. Check `openshell status` and `openshell sandbox list`. Use a dedicated gateway because Pirlo reconciles its sandbox inventory on startup. The control VM needs a route to the chosen console on TCP 443.
- **Agent** needs a separate OpenClaw profile or test gateway (tested with 2026.12.14), no OpenShell management credentials, and only the worker API connection. Restrict the trial agent to Pirlo tools. Do not copy your primary OpenClaw state or grant shell, file, browser or unrestricted web tools.
- **Owner** can use a desktop browser on control loopback or an SSH local forward from a trusted computer. For a phone, configure the separate [trusted proxy](../controller/README.md#owner-identity) with the exact login and HTTPS origin. Verify an unauthorized identity is refused. Never expose the token-mode server to the LAN.
- **TLS** must validate the UniFi console address. Check its certificate includes the private IPv4 address as a SAN. A private CA must be independently verified and configured in the gateway's `additional_ca_bundle`. An untrusted certificate or mismatched name is a stop condition.

## Check reachability before entering a key

Run `python3 tests/home/check-console.py <private-LAN-IPv4> [--ca /path/to/verified-ca.pem]` from the dedicated control VM. It makes one TLS connection without sending an HTTP request or a credential. It does not test the gateway proxy or API compatibility. If you add a CA, restart only the dedicated test gateway. Check the IP SAN, issuer and expiry before continuing. Never copy a CA from an unverified connection into the trust store.

The paired gateway and mobile workflows have been tested separately on a single host. Start with an isolated OpenClaw test account on the disposable control system and a trusted browser on loopback or an SSH forward. Treat remote pairing with a phone proxy as an additional test. Keep the test account unable to read the owner's home directory, access Docker or use the OpenShell management client.

## Start a test controller

On an already provisioned, dedicated control VM, from the repository root, for a first loopback-only session:

```bash
umask 077
npm ci --prefix controller --ignore-scripts --no-audit --no-fund
openshell profile import -f services/protect/profile.yaml
openshell profile import -f services/network/profile.yaml
mkdir -p -m 700 "$HOME/.local/state/pirlo-trial"
export PIRLO_DB="$HOME/.local/state/pirlo-trial/controller.db"
export PIRLO_SERVICES="services/protect/operations.yaml,services/network/operations.yaml"
export PIRLO_PAIRED=1
export PIRLO_CLIENT_TOKEN="$(openssl rand -hex 32)"
export PIRLO_OWNER_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$PIRLO_OWNER_TOKEN" > "$HOME/.local/state/pirlo-trial/owner.token"
node controller/server.ts
```

Open `http://127.0.0.1:18767/console/` on the trusted side. Read the owner token privately from that file and unlock the console. Keep the file off the agent. This example assumes a fresh private directory. A new token is generated each launch. For proxy mode omit the token and file entirely. Configure the three owner settings in the controller guide.

Keep the token-mode example on loopback. The controller does not enforce this choice. On a separate agent with a private tailnet link, the controller may listen on its own restricted tailnet address using `PIRLO_LISTEN` in **proxy mode**. Limit the agent to that address and port 18767. Set the gateway process environment variable `PIRLO_API=http://<control-tailnet-ip>:18767`. The plugin accepts only that exact tailnet IPv4 form on port 18767 or its loopback default. The isolated VM lab instead uses a control-initiated SSH reverse forward to agent loopback. A remote agent must never have access to the owner token. Keep the gateway and Docker management endpoints unreachable.

## Pair, then test

1. In **Agents**, generate a one-use code. Load the repository's `openclaw/` directory on the test gateway. Merge the following settings into its test configuration using the actual absolute plugin path. Preserve existing allowlists. For an existing migrated gateway use `agents.entries` for agent configuration. The first start can rewrite the config, so edit the migrated file thereafter. Never paste a code into chat.

```json
{
  "plugins": {
    "allow": ["pirlo"],
    "load": {"paths": ["/absolute/path/to/Pirlo/openclaw"]},
    "entries": {"pirlo": {"enabled": true, "config": {"mode": "paired","gatewayName": "home-trial"}}}
  }
}
```

2. Supply the code via `PIRLO_PAIRING_CODE` for the first gateway start only. Set the OpenClaw gateway process environment variable `PIRLO_OWNER_ORIGIN` to the owner HTTPS origin for phone links. Verify discovery and remove the code. Ask the agent to list its permissions. Expect none.
3. Check the synthetic [paired lab](https://github.com/SopasGu/Pirlo/actions/workflows/openshell.yml) on the commit under test with `agents=true`. Verify the actual agent cannot reach management or read credentials. Live UniFi compatibility is still unproven. If proceeding with hardware, use a dedicated revocable, minimum-privilege key entered only in the owner Vault. Start with one console.
4. In **Vault**, select Network and supply its RFC 1918 LAN IPv4 (no hostname or tailnet address), port 443 and the lowercase site UUID, or Protect with the 24-character lowercase hex camera ID and one- or two-digit preset number. Test the connection. Stop on a failed check. A 401 or 404 ends the trial. Confirm the assumed Network `/proxy/network` prefix and `X-API-Key` header with the console's local documentation. Never disable verification.
5. Give one test agent **Ask** for listing connected clients or reading camera status, for 120 seconds. Leave PTZ and every other action at **Never**. Ask for a count only. Deny the first request. Repeat with a fresh request, verify the agent, destination, operation and expiry, then approve. Compare the result to the console, allowing for pagination. Expect no key or raw inventory in chat.
6. Verify release in **Active access**, **Activity** and the OpenShell sandbox list. Revoke a second grant and confirm reuse is refused. Stop on any unexpected destination, retained sandbox or unconfirmed cleanup. Read-only requests can still return private data that stays in model history.
7. Unpair the gateway, remove the Vault item after cleanup, revoke the test key at its source and stop the test controller. Remove the trial owner token file and clear the trial environment. Do not delete a shared gateway or other users' data.

For each task note how many taps it took, whether the approval made sense, how long provisioning took, and where you expected clearer feedback.
