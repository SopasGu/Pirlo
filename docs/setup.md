# Set up Pirlo

This guide has two paths:

- **[Try it on GitHub Actions](#try-it-on-github-actions)** with nothing installed. The same labs that test every change run in your own fork, with synthetic keys, a simulated camera and a scripted model.
- **[Install it at home](#install-it-at-home)** to give your own OpenClaw agents scoped access to your own services. This is the layout Pirlo's author runs: one dedicated control VM, an OpenClaw gateway on another machine, and the owner's phone, all on one tailnet.

Tested with Ubuntu 24.04, Node 24.24, Docker 29, NVIDIA OpenShell 0.1.12, OpenClaw 2026.12.14 and Tailscale.

## Try it on GitHub Actions

Every lab below runs on a fresh GitHub-hosted runner. They need no repository secrets, no home network and no model API.

1. Fork the repository, and in your fork open **Actions** and enable workflows.
2. Open a workflow, choose **Run workflow**, set the inputs below and start it.
3. When it finishes, read the job summary and download the artifacts.

| Workflow | Inputs | What you see |
| --- | --- | --- |
| **Mobile console** | none | A phone browser adds keys, one of them through the desktop key page. The owner approves, shortens, denies and revokes, and a real OpenShell sandbox runs each grant. The `Pirlo-console` artifact contains screenshots and `Pirlo-preview.html`, the console with sample data, which you can open offline. |
| **OpenShell qualification** | `agents` on | Paired agents with several services and per-agent rules: Automatic, Ask and Never. Includes the OpenAPI import and an MCP tool. The `agents-console` artifact has the phone screenshots. |
| **OpenShell qualification** | `mcp_film` on | The MCP before/after. With OpenShell's policy alone, a call to the right tool with other arguments reaches the server. Through Pirlo, the same call is refused and nothing arrives. The `mcp-film` artifact has the recorded timeline and the phone approval. |
| **OpenShell qualification** | `bearer` on | A service and an MCP server that take `Authorization: Bearer`. First what OpenShell does with the token, then a whole grant for each: add, test, ask, approve, use, refuse, revoke. |
| **OpenShell qualification** | `relay` on | A device with a self-signed certificate, reached only through Pirlo's pinned relay. A certificate swap is refused before any byte is sent. |
| **OpenClaw integration** | `paired` on, `isolated` off | A real OpenClaw gateway pairs with Pirlo. Its agent asks, the owner approves on a phone browser, and the agent's code runs in the sandbox. |

What these labs are, and what they are not:

- The camera and MCP server are synthetic services that follow the published APIs.
- Model turns come from a script, so the agent's tool calls are fixed.
- The labs prove what reaches a service and what OpenShell and Pirlo refuse. They do not show a real device or a real model's choices.
- The **Two-runner lab** workflow needs the maintainer's Tailscale credentials and won't run in a fork.

## Install it at home

### What you need

- **A control machine.** Pirlo, Docker and a dedicated OpenShell gateway run here. Use a VM or LXD instance that does nothing else. The controller's account joins the `docker` group, which is root-equivalent on that machine. That is why the machine is dedicated. The author's has two processors and 4 GB of memory. Each sandbox may use one processor and 512 MB, or 2 GB for a website login.
- **An agent machine** running OpenClaw. It reaches only the controller's worker API. It never gets Docker, OpenShell or your keys.
- **Tailscale** on both machines and on your phone. The owner console is published with Tailscale Serve, which tells Pirlo who you are. Remote access and phone alerts use external services: Tailscale's coordination server, and Apple's or Google's push service. Alerts are encrypted to your device.
- **An API key** for something you want agents to use:
  - UniFi Network or Protect are built in.
  - Any HTTPS API that takes an API key in an `X-API-Key` header, or a bearer token in `Authorization`, can be imported from its OpenAPI description.
  - An MCP server can be added with per-tool argument rules ([MCP tools](mcp.md)).
  - Use a dedicated key with the narrowest role the service allows.

Your model can be local too. OpenClaw works with a model on your own hardware, and nothing in Pirlo needs a hosted model.

Commands marked **control** run on the control machine as an administrator. Commands marked **agent** run on the OpenClaw machine.

### 1. Prepare the control machine

**control:** install Docker, Node 24 and Git, and create the `pirlo` account and its folders.

```bash
sudo apt-get update && sudo apt-get install -y docker.io git openssl curl
# Install Node 24 from https://nodejs.org so that `node --version` prints v24 and node is at /usr/local/bin/node.
sudo useradd --system --create-home --home-dir /var/lib/pirlo --shell /usr/sbin/nologin pirlo
sudo usermod -aG docker pirlo
sudo install -d -m 700 -o pirlo -g pirlo /var/lib/pirlo /var/lib/pirlo/xdg
sudo install -d -m 755 /etc/pirlo /opt/openshell/bin
```

Join the machine to your tailnet (`sudo tailscale up`). Give it a tag, such as `tag:pirlo`, so your tailnet rules can treat it separately.

### 2. Install OpenShell

**control:** download OpenShell 0.1.12 and check each file against the hash Pirlo tests with.

```bash
cd "$(mktemp -d)"
release=https://github.com/ai-openshell/openshell/releases/download/v0.1.12
fetch() {
  curl -fsSL --retry 3 "$release/$1-x86_64-unknown-linux-$2.tar.gz" -o "$1.tar.gz"
  echo "$3  $1.tar.gz" | sha256sum -c -
  sudo tar -xzf "$1.tar.gz" -C /opt/openshell/bin
}
fetch openshell musl c7a405a031cd2900d04a6489980a01653b6adac003b821dba0d5cc0e46240b5d
fetch openshell-gateway gnu 7bc66d05fce1f374f5d1b3a03b85ffb3feeb89a90c3caec60fed597b7577b6b5
fetch openshell-driver-docker gnu ac78851c1913aebde0fa952266f8cdd77515b67941ed3abaa165e81fd4733efc
/opt/openshell/bin/openshell --version   # openshell 0.1.12
```

### 3. Start a dedicated OpenShell gateway

Pirlo reconciles every sandbox on its gateway at startup. Give it a gateway of its own, and keep all of that gateway's state under `/var/lib/pirlo`.

**control:** write `/etc/pirlo/openshell.env`:

```bash
sudo tee /etc/pirlo/openshell.env >/dev/null <<'EOF'
XDG_CONFIG_HOME=/var/lib/pirlo/xdg/config
XDG_STATE_HOME=/var/lib/pirlo/xdg/state
XDG_DATA_HOME=/var/lib/pirlo/xdg/data
OPENSHELL_SYSTEM_GATEWAY_DIR=/var/lib/pirlo/xdg/system
OPENSHELL_LOCAL_TLS_DIR=/var/lib/pirlo/xdg/state/openshell/tls
PATH=/opt/openshell/bin:/usr/local/bin:/usr/bin:/bin
EOF
```

You'll fill in the relay's CA path in step 5. Write the gateway config now:

```bash
sudo tee /etc/pirlo/gateway.toml >/dev/null <<'EOF'
[openshell]
version = 2
[openshell.gateway]
compute_driver = "docker"
[openshell.supervisor.network]
additional_ca_bundle = "/etc/pirlo/relay-ca.pem"
EOF
```

Create the gateway's certificates as `pirlo`:

```bash
sudo -u pirlo bash -c 'set -a; . /etc/pirlo/openshell.env
  mkdir -p "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME" "$OPENSHELL_SYSTEM_GATEWAY_DIR"
  openshell-gateway generate-certs --output-dir "$OPENSHELL_LOCAL_TLS_DIR" --server-san host.openshell.internal'
```

Add the service `/etc/systemd/system/pirlo-openshell.service`:

```ini
[Unit]
Description=Dedicated OpenShell gateway for Pirlo
After=docker.service network-online.target
Requires=docker.service

[Service]
User=pirlo
Group=pirlo
EnvironmentFile=/etc/pirlo/openshell.env
ExecStart=/opt/openshell/bin/openshell-gateway --config /etc/pirlo/gateway.toml
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

The gateway reads `additional_ca_bundle` at start, so wait to start it until step 5 has created that file.

### 4. Install Pirlo

**control:**

```bash
sudo git clone https://github.com/SopasGu/Pirlo /opt/pirlo
sudo npm ci --prefix /opt/pirlo/controller --ignore-scripts --no-audit --no-fund
```

### 5. Create the relay for devices with self-signed certificates

UniFi consoles and most home devices present a self-signed certificate. OpenShell can't pin one, so sandboxes reach these devices through Pirlo's relay. The relay checks each connection's certificate against the one you trusted, before it forwards a byte. See [Devices with self-signed certificates](../README.md#devices-with-self-signed-certificates) for why.

**control:** create the relay's certificate. Its CA can vouch only for `host.openshell.internal`, and its private key is deleted right after signing.

```bash
sudo bash /opt/pirlo/controller/relay-cert.sh /etc/pirlo/relay 127.0.0.1
sudo cp /etc/pirlo/relay/relay-ca.pem /etc/pirlo/relay-ca.pem
sudo chown root:pirlo /etc/pirlo/relay /etc/pirlo/relay/relay.key
sudo chmod 750 /etc/pirlo/relay && sudo chmod 640 /etc/pirlo/relay/relay.key
```

`127.0.0.1` is the address sandboxes use to reach the host in the tested setup. If your sandboxes reach the host at another IPv4 address, use that address here and in `PIRLO_RELAY_LISTEN` (step 6).

Now start the gateway and register it for the `pirlo` account:

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now pirlo-openshell
sudo -u pirlo bash -c 'set -a; . /etc/pirlo/openshell.env
  openshell gateway add https://127.0.0.1:17670 --local --name pirlo && openshell status'
```

Import the provider profiles of the services you will use. Profiles name a credential and its header. They never hold one.

- `openapi` is for services imported through **More services** that take an API key in `X-API-Key`.
- `bearer` is for imported services and MCP servers that take a bearer token.
- `mcp` is for MCP servers that take an API key in `X-API-Key`.
- `web` is for website logins.
- Leave out any you won't use.

```bash
cd /opt/pirlo
for s in network protect openapi bearer web; do
  sudo -u pirlo bash -c "set -a; . /etc/pirlo/openshell.env; openshell profile import -f services/$s/profile.yaml"
done
```

**Already running Pirlo?** To use bearer tokens, import the `bearer` profile, then update the controller and the OpenClaw plugin together. An older plugin doesn't tell agents to write `Bearer `, so their requests would get a 401 from the service. Your existing services, keys and rules stay as they are.

Website logins run in Microsoft's Playwright browser image, which is large. Download it now, or the first login you add waits for it:

```bash
sudo docker pull "$(sed -n 's/^ *image: //p' /opt/pirlo/services/web/operations.yaml)"
```

### 6. Configure and start the controller

Pick the tailnet address the agent machine will use to reach the worker API (`tailscale ip -4`). Pick your console address too: the machine's Serve name, such as `https://pirlo-control.<your-tailnet>.ts.net`.

**control:** write `/etc/pirlo/controller.env`. It holds one secret, the client token, so only root and `pirlo` may read it.

```bash
sudo install -m 640 -o root -g pirlo /dev/null /etc/pirlo/controller.env
sudo tee /etc/pirlo/controller.env >/dev/null <<EOF
PIRLO_DB=/var/lib/pirlo/controller.db
PIRLO_PAIRED=1
PIRLO_SERVICES=services/protect/operations.yaml,services/network/operations.yaml
PIRLO_CLIENT_TOKEN=$(openssl rand -hex 32)
PIRLO_LISTEN=$(tailscale ip -4)
PIRLO_OWNER_SOCKET=/run/pirlo/owner.sock
PIRLO_OWNER_LOGIN=you@example.com
PIRLO_OWNER_ORIGIN=https://pirlo-control.your-tailnet.ts.net
PIRLO_DROP_SOCKET=/run/pirlo/drop.sock
PIRLO_DROP_ORIGIN=https://pirlo-control.your-tailnet.ts.net:8443
PIRLO_RELAY_LISTEN=127.0.0.1
PIRLO_RELAY_PORTS=18800-18819
PIRLO_RELAY_CERT=/etc/pirlo/relay/relay.pem
PIRLO_RELAY_KEY=/etc/pirlo/relay/relay.key
EOF
```

Replace these placeholders:

- `PIRLO_OWNER_LOGIN`: your Tailscale login, exactly as Tailscale shows it.
- `PIRLO_OWNER_ORIGIN` and `PIRLO_DROP_ORIGIN`: your machine's Serve name.
- `PIRLO_SERVICES`: keep only the services you use. Services you import later from an OpenAPI description don't go here.

[Controller settings](../controller/README.md#settings-for-a-real-deployment) explains every setting.

Add the service `/etc/systemd/system/pirlo-controller.service`:

```ini
[Unit]
Description=Pirlo controller
After=pirlo-openshell.service tailscaled.service
Requires=pirlo-openshell.service

[Service]
User=pirlo
Group=pirlo
WorkingDirectory=/opt/pirlo
EnvironmentFile=/etc/pirlo/openshell.env
EnvironmentFile=/etc/pirlo/controller.env
RuntimeDirectory=pirlo
RuntimeDirectoryMode=0700
UMask=0077
ExecStart=/usr/local/bin/node controller/server.ts
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now pirlo-controller
journalctl -u pirlo-controller -n 20
```

### 7. Publish the console on your tailnet

**control:** send the console and the desktop key page through Tailscale Serve, to their Unix sockets.

```bash
sudo tailscale serve --bg --https=443 unix:/run/pirlo/owner.sock
sudo tailscale serve --bg --https=8443 unix:/run/pirlo/drop.sock
tailscale serve status
```

Serve tells Pirlo which login is asking, and Pirlo accepts only `PIRLO_OWNER_LOGIN`. **Every device signed in as you counts as you**, including the agent machine if it uses your login. Use your tailnet rules to allow only these connections:

- your phone and computer to the console on port 443;
- your computer to the key page on port 8443;
- the agent machine to the worker API on TCP 18767, and nothing else on the control machine.

On your phone, open the console address and add it to the home screen. On iPhone that's Safari's **Share → Add to Home Screen**, iOS 16.4 or later. Then open **Agents** and tap **Turn on alerts**.

### 8. Connect OpenClaw

**agent:** run OpenClaw under an account that can't use Docker, can't use OpenShell, and can't read your home directory. Copy the plugin to a read-only place, such as `/opt/pirlo-openclaw`, from the same Pirlo version as the controller (its `openclaw/` folder).

In the console, open **Agents** → **Pair a gateway**. You get a code that works once, for five minutes. Merge these settings into the gateway's OpenClaw config, using the plugin's real path and keeping any allowlists you already have:

```json
{
  "plugins": {
    "allow": ["pirlo"],
    "load": { "paths": ["/opt/pirlo-openclaw"] },
    "entries": { "pirlo": { "enabled": true, "config": { "mode": "paired", "gatewayName": "home" } } }
  }
}
```

Set these in the gateway process's environment, for example in its systemd environment file:

```bash
PIRLO_API=http://<control machine's tailnet IPv4>:18767
PIRLO_OWNER_ORIGIN=https://pirlo-control.your-tailnet.ts.net
PIRLO_PAIRING_CODE=<the code from the console>   # first start only
```

Restart the gateway. The agents it runs appear in **Agents** with no access. Then remove `PIRLO_PAIRING_CODE`, because the code is used up.

Some notes on agent configuration:

- An agent with a `tools.allow` list needs `"pirlo"` in it. An agent with a skills allowlist needs the `pirlo` skill.
- Optional: set `plugins.entries.pirlo.hooks.allowConversationAccess` to `true`. Each turn, the agent then gets a one-line-per-service note about what it may ask for. The hook never reads the conversation. OpenClaw just counts every prompt hook as conversation access.
- [Paired mode](../openclaw/README.md#paired-mode) covers the tools, the guidance agents get, and when grants are released.

### 9. Add a key and set rules

1. **Vault → Add a key.** Pick a service. For a device on your network, Pirlo finds it and shows its certificate fingerprint for you to trust.
   - Paste the key on the phone. Or tap **Paste it on your PC instead** and use the key page on your computer.
   - The key goes straight to OpenShell. Pirlo never stores it, logs it or shows it again.
2. **Test.** Pirlo makes one fixed request through OpenShell to confirm the key works.
3. **Agents → rules.** For each agent and operation, choose **Never** (the default), **Ask** or **Automatic** with a longest duration. Start with Ask on reads, and leave writes at Never.
4. **Other services.**
   - **More services** imports an OpenAPI description. You review every route before saving. This works for HTTPS services that take an API key in an `X-API-Key` header or a bearer token.
     - Check **How your key is sent** against the service's own documentation. The description only suggests it.
     - Paste a bearer token alone, without the word `Bearer`.
   - For an MCP server, follow [MCP tools](mcp.md).

### 10. Make a first request

Ask your agent something the rules allow, such as "How many devices are on my network?"

1. Your phone shows the agent, the operation, any values it named, and the duration. Approve, shorten or deny.
2. Watch **Active access**. The grant closes when the agent releases it or the time runs out.
3. Open **Activity**: it shows who was allowed what, and when it ended.

Try **Revoke access** on a running grant. The grant is marked closed only after OpenShell confirms the sandbox is gone.

## Keep it running

- **Update:** `cd /opt/pirlo && sudo git pull && sudo npm ci --prefix controller --ignore-scripts --no-audit --no-fund && sudo systemctl restart pirlo-controller`. Update the agent's plugin copy from the same version.
- **Back up** `/var/lib/pirlo` as a whole. It holds Pirlo's database and the OpenShell gateway's state, including the providers that hold your keys. Keep backups as private as the machine itself.
- **Remove a key** from **Vault**. Pirlo deletes the OpenShell provider and confirms it is gone. Revoke the key at its source as well.

## When something goes wrong

| What you see | What to do |
| --- | --- |
| The controller stops at start with `PIRLO_LISTEN must be one tailnet IPv4 address` | Use the control machine's own `100.x` address from `tailscale ip -4`. |
| The plugin says `PIRLO_API must be http://<tailnet IPv4>:18767` | `PIRLO_API` takes exactly that form, or nothing for loopback. |
| The console doesn't open, or refuses you | Check `tailscale serve status`, that `PIRLO_OWNER_LOGIN` matches your Tailscale login exactly, and that `PIRLO_OWNER_ORIGIN` matches the address you opened. |
| A key test says `tls` or `Certificate not trusted` | The device's certificate changed, or the relay CA isn't in the gateway's `additional_ca_bundle`. Check and trust it again in **Vault**. |
| A grant shows **Cleanup unconfirmed** | Pirlo couldn't confirm the sandbox is gone, and keeps retrying. Check `pirlo-openshell` and Docker. |
| The controller won't start after a crash | Pirlo found a sandbox it can't account for. Check `journalctl -u pirlo-controller`. It removes orphans it owns (`pirlo-` plus 13 hex digits) and stops on anything it can't remove. |

For what Pirlo trusts and what it doesn't, see [Security and privacy boundaries](../README.md#security-and-privacy-boundaries).
