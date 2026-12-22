# MCP tool connections

Pirlo acts as an MCP client. A paired OpenClaw agent requests a Vault operation and supplies structured arguments to `pirlo_execute`. The controller chooses the tool and generates a fixed client program. A worker cannot run arbitrary Python in this grant. OpenShell enforces the host, port, binary, MCP methods and exact tool name. Its native [MCP rules](https://github.com/ai-openshell/openshell/blob/v0.1.12/docs/how-it-works/policies/schema.mdx#L340) do not constrain tool arguments. Pirlo enforces those separately before dispatch.

## Supported subset

The connector supports [Streamable HTTP for MCP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) with HTTPS, JSON replies, and either an API key in `X-API-Key` or a bearer token in `Authorization`. It opens a fresh session for each execution, accepts up to eight discovery pages and 256 tools, and returns only bounded text output. Treat the server and its text as untrusted. There is no OAuth, stdio process launch, SSE response handling (a server that answers `text/event-stream` fails **Test**, whichever kind of key it takes), client-side sampling, arbitrary request forwarding or credential export. Do not connect an untrusted server to a valuable key. Server behavior can change without a schema change.

## Prepare a reviewed service

1. Export a complete `tools/list` result from the server's trusted administration environment. Use a single JSON object with a `tools` array, or a JSON-RPC result envelope. The import runs offline. Inspect the file for sensitive defaults and keep it private.
2. Write a separate owner selection. The [synthetic example](../tests/mcp/selection.json) allows only `move_camera` with `camera=front_door` and the integer `preset=1`. Replace the example host, port, path and tool choices for your server. Use a unique provider name and a DNS name with a trusted certificate. Each argument must be an explicit list of permitted strings, integers or booleans. All listed argument names are required. Lists combine independently. Use separate operations for correlated choices. If the server takes `Authorization: Bearer <token>`, add `"auth": "bearer"`. Without it the key goes in `X-API-Key`. The choice is yours alone: nothing in the server's tool list can set it.
3. From the repository root with Node 24, the controller dependency and Python 3.12 available, try this offline example.

```bash
umask 077
mkdir -p artifacts
python3 controller/import-mcp.py tests/mcp/list.json tests/mcp/selection.json > artifacts/camera-mcp.json
diff -u tests/mcp/service.json artifacts/camera-mcp.json
```

4. For a real selection, review the generated file before deploying it. Import the trusted profile with `openshell profile import -f services/mcp/profile.yaml`, or `services/bearer/profile.yaml` for a bearer token. Add the generated file path to the comma-separated `PIRLO_SERVICES` on the controller and restart in paired mode. In Vault, add the item and enter its key. Paste a bearer token alone, without the word `Bearer`. **Test** performs initialization and live discovery through OpenShell, with no `tools/call` permission. The synthetic fixture only works inside the lab.
5. In Agents choose the enrolled agent, item and tool. Start with Ask. The tool is absent from agent access until the owner sets a rule. Ask the agent to call `pirlo_list_access`, request the operation, then use `pirlo_execute` with its grant ID and the exact allowed arguments. Release immediately afterwards.

```json
{"grantId":"<active grant ID>","arguments":{"camera":"front_door","preset":1}}
```

At execution, the fixed client re-lists the tools and checks the reviewed tool's full descriptor fingerprint before invoking it. A mismatch fails the execution. A changed descriptor or changed allowed values produce a new operation identifier on reimport. Review changes, remove obsolete rules and reauthorize explicitly. A grant may be used repeatedly while active. Revocation blocks new calls but cannot undo completed remote actions. Sandbox deletion cannot guarantee server-side session deletion.

[OpenShell qualification](https://github.com/SopasGu/Pirlo/actions/workflows/openshell.yml) with `agents=true` exercises synthetic discovery, a signed-in call, refused code, other tools, extra fields, another camera and preset, descriptor drift, teardown and key scans. With `bearer=true` it runs a whole grant on a server that takes a bearer token. The mock checks which calls reached it.
