import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual, promisify } from "node:util"
import { binary, config, endpointPolicy, image, unbound, type Binding, type Policy } from "./catalog.ts"
import type { Runtime } from "./controller.ts"
import type { Grant } from "./store.ts"

const execute = promisify(execFile)
const runner = readFileSync(new URL("./runner.py", import.meta.url), "utf8")

// The CLI gets only what it needs to find its gateway: OpenShell resolves its config, state and
// gateway registry from these (openshell-core and openshell-bootstrap paths.rs, 0.1.12).
function openshellEnv() {
  const keep = ["PATH", "HOME", "OPENSHELL_LOCAL_TLS_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME",
    "OPENSHELL_SYSTEM_GATEWAY_DIR"]
  return Object.fromEntries(keep.filter(name => process.env[name]).map(name => [name, process.env[name]!]))
}

class RuntimeFailure extends Error {
  name = "RuntimeFailure"
}

// `extra` carries a key to `provider create/update --credential NAME` (the environment-lookup form),
// so the value is never on a command line. Errors name only the subcommand.
async function cli(...args: string[]) {
  return run(args)
}

async function run(args: string[], extra: Record<string, string> = {}) {
  try {
    const { stdout } = await execute("openshell", args, {
      env: { ...openshellEnv(), ...extra }, timeout: 60_000, killSignal: "SIGKILL",
    })
    return stdout
  } catch {
    throw new RuntimeFailure("OpenShell failed during " + args.slice(0, 2).join(" "))
  }
}

async function json(...args: string[]) {
  return JSON.parse(await cli(...args, "--output", "json"))
}

async function sandboxes() {
  const result = await json("sandbox", "list")
  if (result.next_page_token || !Array.isArray(result.sandboxes)) throw new Error("Incomplete inventory")
  return result.sandboxes as Array<{
    id: string, name: string, phase: string, current_policy_version: number,
    configuration_admission?: { state: string, policy_hash: string, policy_version: number }
  }>
}

async function withPolicy(content: object, run: (path: string) => Promise<unknown>) {
  const directory = await mkdtemp(join(tmpdir(), "pirlo-"))
  try {
    const path = join(directory, "policy.yaml")
    await writeFile(path, JSON.stringify(content), { mode: 0o600 })
    await run(path)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function apply(name: string, content: Policy) {
  await withPolicy(content, path => cli("policy", "set", name, "--policy", path, "--wait"))
}

async function hasReference(name: string) {
  const answer = await cli("sandbox", "exec", "-n", name, "--no-login-shell", "--", binary, "-c",
    `import os; print('present' if os.environ.get('${config.variable}') else 'absent')`)
  if (!["present", "absent"].includes(answer.trim())) throw new Error("Unknown reference state")
  return answer.trim() === "present"
}

// OpenShell 0.1.12 names a provider's policy layer this way (openshell-policy compose.rs).
export function providerRule(provider: string) {
  const name = provider.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase().replace(/^_+|_+$/g, "")
  return "_provider_" + (name || "unnamed")
}

export function matchesPolicy(expected: Policy, applied: unknown) {
  const layer = providerRule(config.provider)
  return isDeepStrictEqual(applied, { version: 1, network_policies: {
    [layer]: { name: layer },
    [config.provider]: { ...expected.network_policies[config.provider], name: config.provider },
  } })
}

const marker = "PIRLO-RESULT "

// Run the worker's code without treating its exit status as an OpenShell failure.
async function exec(name: string, code: string) {
  const args = ["sandbox", "exec", "-n", name, "--no-login-shell", "--", binary, "-I", "-c", runner, code, config.variable]
  const stdout = await new Promise<string>(resolve => execFile("openshell", args, {
    env: openshellEnv(), timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 1 << 20,
  }, (_error, out) => resolve(String(out ?? ""))))
  // The worker can write to stdout directly. Even the exit status saved in activity is self-reported.
  const line = stdout.split("\n").reverse().find(line => line.trimStart().startsWith(marker))
  try {
    const result = JSON.parse(line!.trimStart().slice(marker.length))
    if (Number.isInteger(result.exit) && typeof result.output === "string" && typeof result.truncated === "boolean")
      return { exit: result.exit as number, output: result.output.slice(-4000), truncated: result.truncated }
  } catch {}
  return { exit: null, output: "No result: the code timed out, exited abruptly or the sandbox was unreachable.",
    truncated: false }
}

// A fixed program written by Pirlo: one request, no redirects, TLS verified, status code only.
const probeProgram = `
import http.client, os, ssl, sys
host, port, method, path, header, variable = sys.argv[1:7]
try:
    c = http.client.HTTPSConnection(host, int(port), timeout=20, context=ssl.create_default_context())
    c.request(method, path, headers={header: os.environ[variable]})
    r = c.getresponse()
    r.read(65536)
    print("PIRLO-PROBE", r.status)
except ssl.SSLError:
    print("PIRLO-PROBE tls")
except Exception:
    print("PIRLO-PROBE unreachable")
`

class CleanupUnconfirmed extends Error {
  name = "CleanupUnconfirmed"
}

export function probeResult(line: string, expect: number) {
  const value = /^PIRLO-PROBE (\S+)$/.exec(line.trim())?.[1]
  if (!value) return "setup_failed"
  if (value === "tls" || value === "unreachable") return value
  const status = Number(value)
  if (status === expect) return "ok"
  if (status === 401) return "key_rejected"
  if (status === 403) return "denied"
  if (status >= 500) return "upstream_error"
  return "unexpected_status"
}

export class OpenShell implements Runtime {
  async credential(provider: string) {
    const result = await json("provider", "list")
    if (result.next_page_token || !Array.isArray(result.providers)) throw new Error("Incomplete provider list")
    const found = result.providers.find((p: { name: string }) => p.name === provider)
    return found && { id: String(found.id), type: String(found.type), keys: [...(found.credential_keys ?? [])].map(String),
      version: Number(found.resource_version ?? 0) }
  }

  async storeCredential(provider: string, key: string, update: boolean) {
    const args = update ? ["provider", "update", provider, "--credential", config.variable]
      : ["provider", "create", "--name", provider, "--type", config.profile, "--credential", config.variable]
    await run(args, { [config.variable]: key })
  }

  async deleteCredential(provider: string) {
    await cli("provider", "delete", provider)
  }

  async probe(binding: Binding, name: string) {
    const test = config.vault!.test
    const content = endpointPolicy([test], binding)
    try {
      await this.provision({ sandbox: name, scope: { policy: content } } as Grant, () => {})
      const stdout = await new Promise<string>(resolve => execFile("openshell", ["sandbox", "exec", "-n", name,
        "--no-login-shell", "--", binary, "-I", "-c", probeProgram, binding.host, String(binding.port), test.method,
        test.path, config.header, config.variable], { env: openshellEnv(), timeout: 45_000,
        killSignal: "SIGKILL", maxBuffer: 1 << 16 }, (_error, out) => resolve(String(out ?? ""))))
      const line = stdout.split("\n").reverse().find(l => l.startsWith("PIRLO-PROBE ")) ?? ""
      return probeResult(line, config.vault!.expect)
    } finally {
      try {
        await this.remove(name, content)
      } catch {
        throw new CleanupUnconfirmed("Test sandbox removal unconfirmed")
      }
    }
  }

  async execute(grant: Grant, code: string) {
    return exec(grant.sandbox, code)
  }

  async inventory() {
    return new Map((await sandboxes()).map(box => [box.name, box.id]))
  }

  async provision(grant: Grant, check: () => void) {
    const name = grant.sandbox
    // Only a trusted idle process runs before the grant is verified.
    await withPolicy(unbound(grant.scope.policy), path =>
      cli("sandbox", "create", "--name", name, "--from", image, "--policy", path,
        "--no-auto-providers", "--detach", "--", "sleep", "600"))
    check()
    const id = (await this.inventory()).get(name)
    if (!id || await hasReference(name)) throw new Error("Unexpected baseline")
    check()
    await cli("sandbox", "provider", "attach", name, config.provider)
    if (await hasReference(name)) throw new Error("Reference available before binding")
    check()
    await apply(name, grant.scope.policy)
    for (let attempt = 0; attempt < 30; attempt++) {
      check()
      if (await hasReference(name)) return id
      await sleep(1000)
    }
    throw new Error("Provider never became available")
  }

  async verify(grant: Grant) {
    const name = grant.sandbox
    const providers = await json("sandbox", "provider", "list", name)
    const expected = [{ name: config.provider, type: config.profile, credential_keys: [config.variable], config_keys: [] }]
    if (providers.next_page_token || !isDeepStrictEqual(providers.providers, expected) || !await hasReference(name))
      throw new Error("Unexpected provider")
    const applied = await json("policy", "get", name, "--full")
    const box = (await sandboxes()).find(box => box.name === name)
    const ack = box?.configuration_admission
    if (!box || box.id !== grant.runtimeId || box.phase !== "Ready" || ack?.state !== "accepted"
        || !applied.hash || ack.policy_hash !== applied.hash || ack.policy_version !== applied.version
        || box.current_policy_version !== applied.version || applied.active_version !== applied.version
        || applied.sandbox !== name || applied.status !== "effective"
        || !matchesPolicy(grant.scope.policy, applied.policy))
      throw new RuntimeFailure("Effective policy mismatch")
  }

  async remove(name: string, content?: Policy) {
    if (!(await this.inventory()).has(name)) return
    if (content) {
      try {
        await apply(name, unbound(content))
        await cli("sandbox", "provider", "detach", name, config.provider, "--wait", "--timeout", "30")
        if (await hasReference(name)) throw new Error("Reference still present")
      } catch {
        // Partial provisioning and drift can make detach impossible.
        // Require destruction of the entire disposable sandbox in all cases.
        console.warn("Falling back to sandbox deletion for", name)
      }
    }
    await cli("sandbox", "delete", name)
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!(await this.inventory()).has(name)) return
      await sleep(500)
    }
    throw new Error("Deletion unconfirmed")
  }
}
