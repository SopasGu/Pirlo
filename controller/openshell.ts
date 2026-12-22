import { mcpProgram } from "./mcp.ts"
import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual, promisify } from "node:util"
import { serviceById, unbound, type Binding, type Policy, type Scope } from "./catalog.ts"
import type { ListRead, Runtime, Step } from "./controller.ts"
import type { Grant } from "./store.ts"
import { authPrefix, type Choices, type Route } from "./service.ts"
import { clip, runFiles } from "./files.ts"
import { RUN_SECONDS, SigninFailed, signinPolicy, signinResult } from "./web.ts"

const execute = promisify(execFile)
const runner = readFileSync(new URL("./runner.py", import.meta.url), "utf8")
// Website logins run in a browser image: Node drives Chromium, and only Chromium may reach the network.
const browser = readFileSync(new URL("./browser.mjs", import.meta.url), "utf8")
const node = ["/usr/local/bin/node", "--input-type=module", "-e"]

// What one sandbox may use of the control machine, so agent code cannot starve Pirlo, OpenShell or another
// grant. Docker and Podman enforce both. One processor, because Docker refuses a limit above what the machine has.
export const caps = (web: boolean) => ({ cpu: "1", memory: web ? "2Gi" : "512Mi" })

// Only a trusted idle process runs until the grant is verified, and it ends by itself.
export function createArgs(name: string, box: { image: string, web?: unknown }, policy: string) {
  const { cpu, memory } = caps(!!box.web)
  return ["sandbox", "create", "--name", name, "--from", box.image, "--policy", policy, "--cpu", cpu, "--memory", memory,
    "--no-auto-providers", "--detach", "--", "sleep", box.web ? "1200" : "600"]
}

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

async function run(args: string[], extra: Record<string, string> = {}, timeout = 60_000) {
  try {
    const { stdout } = await execute("openshell", args, {
      env: { ...openshellEnv(), ...extra }, timeout, killSignal: "SIGKILL",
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

// What one sandbox runs with: its interpreter and the variable that holds its provider's placeholder.
type Box = Pick<Scope, "binary" | "variable" | "web">

async function hasReference(name: string, box: Box) {
  const look = box.web
    ? [...node, `console.log(process.env.${box.variable} || process.env.${box.web.jsonVariable} ? "present" : "absent")`]
    : [box.binary, "-c", `import os; print('present' if os.environ.get('${box.variable}') else 'absent')`]
  const answer = await cli("sandbox", "exec", "-n", name, "--no-login-shell", "--", ...look)
  if (!["present", "absent"].includes(answer.trim())) throw new Error("Unknown reference state")
  return answer.trim() === "present"
}

// OpenShell 0.1.12 names a provider's policy layer this way (openshell-policy compose.rs).
export function providerRule(provider: string) {
  const name = provider.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase().replace(/^_+|_+$/g, "")
  return "_provider_" + (name || "unnamed")
}

export function matchesPolicy(expected: Policy, applied: unknown) {
  const [provider] = Object.keys(expected.network_policies)
  const layer = providerRule(provider)
  // OpenShell adds the layer while the provider is attached. A policy that binds nothing has no provider.
  const attached = expected.network_policies[provider].endpoints.some(e => e.credential_binding)
  return isDeepStrictEqual(applied, { ...expected, network_policies: {
    ...(attached ? { [layer]: { name: layer } } : {}),
    [provider]: { ...expected.network_policies[provider], name: provider },
  } })
}

const marker = "PIRLO-RESULT "

// Run the worker's code without treating its exit status as an OpenShell failure.
async function exec(name: string, box: Box, code: string) {
  const { web } = box
  const args = ["sandbox", "exec", "-n", name, "--no-login-shell", "--", ...(web
    ? [...node, browser, "--", "run", JSON.stringify({ start: web.start, hosts: web.hosts, seconds: RUN_SECONDS }), code]
    : [box.binary, "-I", "-c", runner, code, box.variable])]
  const stdout = await new Promise<string>(resolve => execFile("openshell", args, {
    // Room for the files a run returns: up to 3 MB, base64-encoded, plus the text.
    env: openshellEnv(), timeout: web ? (RUN_SECONDS + 35) * 1000 : 45_000, killSignal: "SIGKILL", maxBuffer: 8 << 20,
  }, (_error, out) => resolve(String(out ?? ""))))
  // The worker can write to stdout directly. Even the exit status saved in activity is self-reported.
  const line = stdout.split("\n").reverse().find(line => line.trimStart().startsWith(marker))
  try {
    const result = JSON.parse(line!.trimStart().slice(marker.length))
    if (Number.isInteger(result.exit) && typeof result.output === "string" && typeof result.truncated === "boolean") {
      const files = runFiles(result.files)
      return { exit: result.exit as number, output: clip(result.output), truncated: result.truncated, ...(files.length ? { files } : {}) }
    }
  } catch {}
  return { exit: null, output: "No result: the code timed out, used more memory than its sandbox has, exited abruptly or the sandbox was unreachable.",
    truncated: false }
}

// A fixed program written by Pirlo: one request, no redirects, TLS verified, status code only.
// `prefix` is "Bearer " for a bearer token and empty otherwise. Some APIs refuse a request without a User-Agent.
export const probeProgram = `
import http.client, os, ssl, sys
host, port, method, path, header, variable, prefix = sys.argv[1:8]
try:
    c = http.client.HTTPSConnection(host, int(port), timeout=20, context=ssl.create_default_context())
    c.request(method, path, headers={"User-Agent": "Pirlo", header: prefix + os.environ[variable]})
    r = c.getresponse()
    r.read(65536)
    print("PIRLO-PROBE", r.status)
except ssl.SSLError:
    print("PIRLO-PROBE tls")
except Exception:
    print("PIRLO-PROBE unreachable")
`

// A fixed program written by Pirlo: one GET of a list, then only [value, name] pairs leave the sandbox.
export const choicesProgram = `
import http.client, json, os, ssl, sys
host, port, path, header, variable, prefix, where, key, label = sys.argv[1:10]
def say(**result):
    print("PIRLO-CHOICES", json.dumps(result))
try:
    c = http.client.HTTPSConnection(host, int(port), timeout=20, context=ssl.create_default_context())
    c.request("GET", path, headers={"User-Agent": "Pirlo", header: prefix + os.environ[variable]})
    r = c.getresponse()
    body = r.read(4194305)
    if r.status != 200 or len(body) > 4194304:
        say(status=r.status)
    else:
        data = json.loads(body)
        for part in [p for p in where.split(".") if p]:
            data = data.get(part) if isinstance(data, dict) else None
        rows = data if isinstance(data, list) else []
        say(status=200, options=[[str(e[key]), str(e.get(label) or "")[:80]]
                                 for e in rows[:500] if isinstance(e, dict) and isinstance(e.get(key), (str, int))])
except ssl.SSLError:
    say(error="tls")
except ValueError:
    say(error="unexpected_status")
except Exception:
    say(error="unreachable")
`

class CleanupUnconfirmed extends Error {
  name = "CleanupUnconfirmed"
}

export function probeResult(line: string, expect: number) {
  const value = /^PIRLO-PROBE (\S+)$/.exec(line.trim())?.[1]
  if (!value) return "setup_failed"
  if (value === "tls" || value === "unreachable") return value
  return statusResult(Number(value), expect)
}

export function choicesResult(line: string) {
  try {
    const reply = JSON.parse(line.trim().slice("PIRLO-CHOICES ".length))
    if (["tls", "unreachable", "unexpected_status"].includes(reply.error)) return { result: reply.error as string }
    if (!Number.isInteger(reply.status)) return { result: "setup_failed" }
    const result = statusResult(reply.status, 200)
    return result === "ok" ? { result, options: reply.options } : { result }
  } catch {
    return { result: "setup_failed" }
  }
}

function statusResult(status: number, expect: number) {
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

  // `copies`: more variables of the same provider, such as a password escaped for JSON.
  async storeCredential(provider: string, key: string, update: boolean, profile: string, variable: string,
                        copies: Record<string, string> = {}) {
    const values = { [variable]: key, ...copies }
    const args = update ? ["provider", "update", provider] : ["provider", "create", "--name", provider, "--type", profile]
    await run([...args, ...Object.keys(values).flatMap(name => ["--credential", name])], values)
  }

  async deleteCredential(provider: string) {
    await cli("provider", "delete", provider)
  }

  // Pirlo's own sign-in program, in a sandbox where the password is bound and no agent code has run.
  private async signInto(name: string, scope: Pick<Scope, "variable" | "web">) {
    const web = scope.web!
    const settings = { signin: web.signin, start: web.start, user: web.user, hosts: web.hosts, passwordHosts: web.passwordHosts,
      variable: scope.variable, escaped: web.jsonVariable }
    const stdout = await new Promise<string>(resolve => execFile("openshell", ["sandbox", "exec", "-n", name, "--no-login-shell",
      "--", ...node, browser, "--", "signin", JSON.stringify(settings)], { env: openshellEnv(), timeout: 110_000,
      killSignal: "SIGKILL", maxBuffer: 1 << 20 }, (_error, out) => resolve(String(out ?? ""))))
    return signinResult(stdout, web)
  }

  // The owner's check of a website login: one sign-in in a throwaway sandbox. Nothing of it is kept.
  async signin(binding: Binding, name: string, step: (step: Step) => void = () => {}) {
    const spec = serviceById(binding.service).spec
    const policy = signinPolicy(binding.provider, spec.binary, binding.web!)
    const scope = { policy, web: { ...binding.web!, policy, jsonVariable: spec.web!.jsonVariable }, provider: binding.provider,
      image: spec.image, binary: spec.binary, variable: spec.variable, profile: spec.profile } as Scope
    try {
      await this.bound(name, scope, policy, () => {}, step)
      step("signin")
      return await this.signInto(name, scope)
    } finally {
      step("remove")
      try {
        await this.remove(name, scope)
      } catch {
        throw new CleanupUnconfirmed("Test sandbox removal unconfirmed")
      }
    }
  }

  // Fixed reads with the item's key in a throwaway sandbox, allowed exactly these routes.
  private async once(binding: Binding, name: string, routes: Route[], run: (scope: Scope) => Promise<string>,
                     step: (step: Step) => void = () => {}) {
    const service = serviceById(binding.service)
    const spec = service.spec
    const scope = { policy: service.endpointPolicy(routes, binding), provider: binding.provider, image: spec.image,
      binary: spec.binary, variable: spec.variable, profile: spec.profile } as Scope
    try {
      await this.provision({ sandbox: name, scope } as Grant, () => {}, step)
      return await run(scope)
    } finally {
      step("remove")
      try {
        await this.remove(name, scope)
      } catch {
        throw new CleanupUnconfirmed("Test sandbox removal unconfirmed")
      }
    }
  }

  private output(name: string, binary: string, program: string, args: string[], limit: number) {
    return new Promise<string>(resolve => execFile("openshell", ["sandbox", "exec", "-n", name,
      "--no-login-shell", "--", binary, "-I", "-c", program, ...args], { env: openshellEnv(), timeout: 45_000,
      killSignal: "SIGKILL", maxBuffer: limit }, (_error, out) => resolve(String(out ?? ""))))
  }

  // The adapter's test request, inside a sandbox that is already bound.
  private async request(binding: Binding, name: string, scope: Scope) {
    const service = serviceById(binding.service)
    const spec = service.spec
    const test = spec.vault!.test
    const rules = Object.values(service.operations).flatMap(op => op.mcp ? [op.mcp] : [])
    if (rules.length) {
      const program = mcpProgram({ host: binding.host, port: binding.port, path: test.path, header: spec.header, scheme: spec.scheme,
        variable: spec.variable }, rules)
      const check = await exec(name, scope, program)
      return check.exit === 0 && check.output.trim() === "verified" ? "ok" : "setup_failed"
    }
    const stdout = await this.output(name, spec.binary, probeProgram, [binding.host, String(binding.port), test.method,
      test.path, spec.header, spec.variable, authPrefix(spec.scheme)], 1 << 16)
    const line = stdout.split("\n").reverse().find(l => l.startsWith("PIRLO-PROBE ")) ?? ""
    return probeResult(line, spec.vault!.expect)
  }

  // One list read, inside a sandbox that is already bound.
  private async list(binding: Binding, name: string, route: Route, pick: Choices) {
    const spec = serviceById(binding.service).spec
    const stdout = await this.output(name, spec.binary, choicesProgram, [binding.host, String(binding.port), route.path,
      spec.header, spec.variable, authPrefix(spec.scheme), pick.list, pick.id, pick.label], 1 << 20)
    return choicesResult(stdout.split("\n").reverse().find(l => l.startsWith("PIRLO-CHOICES ")) ?? "")
  }

  async probe(binding: Binding, name: string, step?: (step: Step) => void) {
    return (await this.check(binding, name, [], step)).result
  }

  async choices(binding: Binding, name: string, route: Route, pick: Choices, step?: (step: Step) => void) {
    let reply: ReturnType<typeof choicesResult> = { result: "setup_failed" }
    await this.once(binding, name, [route], async () => {
      step?.("request")
      reply = await this.list(binding, name, route, pick)
      return reply.result
    }, step)
    return reply
  }

  // One sandbox allowed the test route and every list route: the key check first, then each list.
  async check(binding: Binding, name: string, lists: ListRead[], step: (step: Step) => void = () => {}) {
    const test = serviceById(binding.service).spec.vault!.test
    const found: Record<string, unknown> = {}
    const result = await this.once(binding, name, [test, ...lists.map(l => l.route)], async scope => {
      step("request")
      const tested = await this.request(binding, name, scope)
      if (tested !== "ok") return tested
      for (const l of lists) {
        step(`list:${l.key}`)
        const reply = await this.list(binding, name, l.route, l.pick)
        if (reply.result !== "ok") return reply.result
        found[l.key] = reply.options
      }
      return "ok"
    }, step)
    return { result, lists: found }
  }

  async execute(grant: Grant, code: string) {
    return exec(grant.sandbox, grant.scope, code)
  }

  async inventory() {
    return new Map((await sandboxes()).map(box => [box.name, box.id]))
  }

  async provision(grant: Grant, check: () => void, step: (step: Step) => void = () => {}) {
    const { sandbox: name, scope } = grant
    if (!scope.web) return this.bound(name, scope, scope.policy, check, step)
    // A website login: Pirlo signs in while the password is bound, then takes the password away. The
    // agent's code can only run once this returns and the grant is verified without it.
    const id = await this.bound(name, scope, scope.web.policy, check, step)
    check()
    step("signin")
    const outcome = await this.signInto(name, scope)
    if (outcome.result !== "ok") throw new SigninFailed(outcome)
    check()
    step("detach")
    await apply(name, scope.policy)
    await cli("sandbox", "provider", "detach", name, scope.provider, "--wait", "--timeout", "30")
    if (await hasReference(name, scope)) throw new Error("Password reference still present")
    return id
  }

  // A sandbox with its provider attached and bound under `policy`.
  private async bound(name: string, box: Scope, policy: Policy, check: () => void, step: (step: Step) => void) {
    step("start")
    // The browser image is large, so its first download can take minutes.
    await withPolicy(unbound(policy), path => run(createArgs(name, box, path), {}, box.web ? 600_000 : 60_000))
    check()
    const id = (await this.inventory()).get(name)
    if (!id || await hasReference(name, box)) throw new Error("Unexpected baseline")
    check()
    step("attach")
    await cli("sandbox", "provider", "attach", name, box.provider)
    if (await hasReference(name, box)) throw new Error("Reference available before binding")
    check()
    step("policy")
    await apply(name, policy)
    step("wait")
    for (let attempt = 0; attempt < 30; attempt++) {
      check()
      if (await hasReference(name, box)) return id
      await sleep(1000)
    }
    throw new Error("Provider never became available")
  }

  async verify(grant: Grant) {
    const name = grant.sandbox
    const providers = await json("sandbox", "provider", "list", name)
    const scope = grant.scope
    // A signed-in browser must have no provider and no placeholder left.
    const expected = scope.web ? []
      : [{ name: scope.provider, type: scope.profile, credential_keys: [scope.variable], config_keys: [] }]
    if (providers.next_page_token || !isDeepStrictEqual(providers.providers, expected) || await hasReference(name, scope) !== !scope.web)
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

  async remove(name: string, scope?: Scope, step: (step: Step) => void = () => {}) {
    if (!(await this.inventory()).has(name)) return
    if (scope) {
      step("unbind")
      try {
        // A signed-in browser had its password detached before the agent got it.
        const detached = scope.web && isDeepStrictEqual((await json("sandbox", "provider", "list", name)).providers, [])
        if (!detached) {
          await apply(name, unbound(scope.web?.policy ?? scope.policy))
          await cli("sandbox", "provider", "detach", name, scope.provider, "--wait", "--timeout", "30")
          if (await hasReference(name, scope)) throw new Error("Reference still present")
        }
      } catch {
        // Partial provisioning and drift can make detach impossible.
        // Require destruction of the entire disposable sandbox in all cases.
        console.warn("Falling back to sandbox deletion for", name)
      }
    }
    step("delete")
    await cli("sandbox", "delete", name)
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!(await this.inventory()).has(name)) return
      await sleep(500)
    }
    throw new Error("Deletion unconfirmed")
  }
}
