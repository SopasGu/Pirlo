import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual, promisify } from "node:util"
import { binary, config, image, policy, type Operation } from "./catalog.ts"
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

async function cli(...args: string[]) {
  try {
    const { stdout } = await execute("openshell", args, {
      env: openshellEnv(), timeout: 60_000, killSignal: "SIGKILL",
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

async function apply(name: string, operation: Operation, bound: boolean) {
  await withPolicy(policy(operation, bound), path => cli("policy", "set", name, "--policy", path, "--wait"))
}

async function hasReference(name: string) {
  const answer = await cli("sandbox", "exec", "-n", name, "--no-login-shell", "--", binary, "-c",
    `import os; print('present' if os.environ.get('${config.variable}') else 'absent')`)
  if (!["present", "absent"].includes(answer.trim())) throw new Error("Unknown reference state")
  return answer.trim() === "present"
}

export function matchesPolicy(operation: Operation, applied: unknown) {
  const expected = policy(operation)
  return isDeepStrictEqual(applied, { version: 1, network_policies: {
    ["_provider_" + config.provider]: { name: "_provider_" + config.provider },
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

export class OpenShell implements Runtime {
  async execute(grant: Grant, code: string) {
    return exec(grant.sandbox, code)
  }

  async inventory() {
    return new Map((await sandboxes()).map(box => [box.name, box.id]))
  }

  async provision(grant: Grant, check: () => void) {
    const name = grant.sandbox
    // Only a trusted idle process runs before the grant is verified.
    await withPolicy(policy(grant.scope.operation, false), path =>
      cli("sandbox", "create", "--name", name, "--from", image, "--policy", path,
        "--no-auto-providers", "--detach", "--", "sleep", "600"))
    check()
    const id = (await this.inventory()).get(name)
    if (!id || await hasReference(name)) throw new Error("Unexpected baseline")
    check()
    await cli("sandbox", "provider", "attach", name, config.provider)
    if (await hasReference(name)) throw new Error("Reference available before binding")
    check()
    await apply(name, grant.scope.operation, true)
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
        || !matchesPolicy(grant.scope.operation, applied.policy))
      throw new RuntimeFailure("Effective policy mismatch")
  }

  async remove(name: string, operation?: Operation) {
    if (!(await this.inventory()).has(name)) return
    if (operation) {
      try {
        await apply(name, operation, false)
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
