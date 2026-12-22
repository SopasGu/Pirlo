import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash, createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { headerValue, paired } from "./paired.js"

const tools = {
  pirlo_list_access: "Show the camera API operation this worker may request and how its code reaches the API.",
  pirlo_request_access: "Request this worker's camera operation for up to two minutes. Waits while the owner decides "
    + "in Pirlo and returns the outcome: active, denied or timed_out.",
  pirlo_access_status: "Check this session's grant again, waiting up to 90 seconds for a pending decision.",
  pirlo_execute: "Run your own Python 3.12 code in this worker's OpenShell sandbox while the grant is active. "
    + "Read the base URL, routes, header and headerValue from pirlo_list_access. headerValue is Python: copy it exactly, "
    + "including any \"Bearer \" in it. The environment variable it reads holds a placeholder; OpenShell inserts the real key only on routes the owner approved, and other routes return 403. "
    + "Print what you need: up to 4,000 characters of output come back.",
  pirlo_release_access: "Close this session's grant.",
}
const params = {
  pirlo_list_access: {},
  pirlo_request_access: {},
  pirlo_access_status: { grantId: { type: "string", description: "Pirlo grant ID from the request" } },
  pirlo_execute: {
    grantId: { type: "string", description: "Pirlo grant ID from the request" },
    code: { type: "string", description: "Python 3.12 source to run in the sandbox, up to 8,192 characters (an emoji counts as two)" },
  },
  pirlo_release_access: { grantId: { type: "string", description: "Pirlo grant ID from the request" } },
}
const pending = ["requested", "approved", "provisioning"]

const run = promisify(execFile)
// Pirlo's worker API: loopback, or one tailnet address when the agent runs on another
// machine. Tailscale encrypts and authenticates that hop; nothing else is accepted.
export function apiBase(value = process.env.PIRLO_API) {
  if (value === undefined) return "http://127.0.0.1:18767"
  const match = /^http:\/\/(100)\.(\d+)\.(\d+)\.(\d+):18767$/.exec(value)
  const octets = match ? match.slice(1).map(Number) : []
  if (!match || octets.join(".") !== match.slice(1).join(".") || octets[1] < 64 || octets[1] > 127 ||
      octets.some(o => o > 255))
    throw new Error("PIRLO_API must be http://<tailnet IPv4>:18767")
  return value
}
const api = apiBase()
// register(api) below names the host API the same; this keeps Pirlo's address reachable there.
const pirloBase = api
const ownerOrigin = process.env.PIRLO_OWNER_ORIGIN ?? "http://127.0.0.1:18767"
if (ownerOrigin !== "http://127.0.0.1:18767" &&
    (new URL(ownerOrigin).protocol !== "https:" || new URL(ownerOrigin).origin !== ownerOrigin))
  throw new Error("Expected a canonical HTTPS owner origin")

// Only the lab's existing parent chat may receive links. Nothing in the tool
// arguments selects a recipient, destination, command or approval decision.
export function reviewLinks(api, execute = run) {
  const children = new Map()
  api.on("subagent_spawned", (event, ctx) => {
    const key = event.childSessionKey
    if (ctx.requesterSessionKey !== "agent:main:main") children.delete(key)
    else if (!children.has(key)) children.set(key, { parent: ctx.requesterSessionKey })
  })
  api.on("subagent_ended", event => { children.delete(event.targetSessionKey) })
  return async (ctx, grant) => {
    const child = children.get(ctx.sessionKey)
    if (!child || grant.state !== "requested" || child.sent === grant.id) return
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(grant.id)) throw new Error("Invalid Pirlo request ID")
    const worker = ctx.agentId === "front" ? "Front Door Checker" : "Camera Status"
    const url = ownerOrigin + "/console/#grant/" + grant.id
    const message = worker + " requested access for 2 min. [Review #" + grant.id.slice(-6) + " in Pirlo](" + url + ")"
    child.sent = grant.id
    try {
      await execute("openclaw", ["gateway", "call", "chat.inject", "--params",
        JSON.stringify({ sessionKey: child.parent, message }), "--json"], { timeout: 15000 })
    } catch {
      child.sent = undefined
      // A notification failure must never grant access or expose CLI output.
      api.logger.warn("Pirlo could not post the review link. Check the Approvals view.")
    }
  }
}

function tool(ctx, name, notify) {
  const role = ctx.agentId
  const properties = params[name]
  return {
    name, label: name, description: tools[name],
    parameters: { type: "object", additionalProperties: false, properties, required: Object.keys(properties) },
    async execute(_id, input, signal) {
      if (!["front", "status"].includes(role) || !ctx.sessionKey?.startsWith("agent:" + role + ":subagent:"))
        throw new Error("Only delegated camera workers may call Pirlo")
      const task = createHash("sha256").update(ctx.sessionKey).digest("hex")
      const keys = Object.keys(input)
      // 8192 UTF-16 code units, the controller's CODE_LIMIT. Its execute route sizes the JSON body for this.
      if (keys.length !== Object.keys(properties).length || keys.some(key => !Object.hasOwn(properties, key))
          || ("grantId" in input && !/^[a-f0-9-]{36}$/.test(input.grantId))
          || ("code" in input && (typeof input.code !== "string" || input.code.length > 8192)))
        throw new Error("Invalid grant arguments")
      const token = readFileSync(join(homedir(), ".pirlo-" + role), "utf8").trim()
      const session = createHmac("sha256", token).update(task).digest("hex")
      const path = "grants/" + input.grantId

      async function call(route, data, timeout = 25_000) {
        const response = await fetch(api + "/v1/" + route, {
          method: data ? "POST" : "GET", redirect: "error",
          headers: { Authorization: "Bearer " + token, "X-Pirlo-Session": session, "Content-Type": "application/json" },
          body: data && JSON.stringify(data),
          signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
        })
        if (!response.ok) throw new Error("Pirlo rejected request: " + response.status)
        return response.json()
      }

      // Poll Pirlo, not the model: one tool call covers the owner's decision and activation.
      async function settle(grant, seconds) {
        const until = Date.now() + seconds * 1000
        while (pending.includes(grant.state) && Date.now() < until) {
          await sleep(500, undefined, { signal })
          grant = await call("grants/" + grant.id)
        }
        return grant
      }

      let details
      if (name === "pirlo_list_access") {
        const { service, operations } = await call("operations")
        const { description, routes } = operations[role]
        details = { operation: role, description, routes, baseUrl: service.url, header: service.header,
          credentialVariable: service.reference, headerValue: headerValue(service.scheme, service.reference) }
      } else if (name === "pirlo_execute") {
        // Lab mode lists a run's files without saving them; paired mode saves them in the workspace.
        const { files, ...ran } = await call(path + "/execute", { code: input.code }, 90_000)
        details = { ...ran, ...(files?.length ? { files: files.map(({ name, type, size }) => ({ name, type, size })) } : {}) }
      } else {
        let grant
        if (name === "pirlo_request_access") {
          grant = await call("grants", {
            agent: role, task, operation: role, seconds: 120,
            purpose: role === "front" ? "Check simulated front door" : "Check simulated camera status",
          })
          await notify(ctx, grant)
          // The request expires after two minutes; activation can take another minute.
          grant = await settle(grant, 190)
        } else if (name === "pirlo_release_access") {
          grant = await call(path + "/release", {})
        } else {
          grant = await settle(await call(path), 90)
        }
        details = { grantId: grant.id, state: grant.state, deadline: grant.deadline }
      }
      return { content: [{ type: "text", text: JSON.stringify(details) }], details }
    },
  }
}

export default {
  id: "pirlo",
  name: "Pirlo",
  register(api) {
    // Paired mode is the product: every configured agent, under the owner's rules. Without it the
    // plugin runs lab mode, a CI test fixture with two fixed workers (front, status) and per-worker
    // tokens against the simulated camera. Lab mode is not a way to run Pirlo.
    if (api.pluginConfig?.mode === "paired" || process.env.PIRLO_PAIRED === "1")
      return void paired(api, { base: pirloBase, ownerOrigin })
    const notify = reviewLinks(api)
    for (const name of Object.keys(tools)) api.registerTool(ctx => tool(ctx, name, notify), { name })
  },
}
