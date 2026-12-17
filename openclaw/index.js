import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHash, createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

const tools = {
  pirlo_list_access: "List the operation available to this worker.",
  pirlo_request_access: "Request the assigned camera operation for up to two minutes. Owner approval is separate.",
  pirlo_access_status: "Wait for a decision and verified activation of this session's grant.",
  pirlo_execute: "Use the approved camera operation. Returns a status marker only.",
  pirlo_release_access: "Close this session's grant.",
}

const run = promisify(execFile)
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
  const needsId = !["pirlo_list_access", "pirlo_request_access"].includes(name)
  return {
    name, label: name, description: tools[name],
    parameters: {
      type: "object", additionalProperties: false,
      properties: needsId ? { grantId: { type: "string", description: "Pirlo grant ID from the request" } } : {},
      required: needsId ? ["grantId"] : [],
    },
    async execute(_id, params, signal) {
      if (!["front", "status"].includes(role) || !ctx.sessionKey?.startsWith("agent:" + role + ":subagent:"))
        throw new Error("Only delegated camera workers may call Pirlo")
      const task = createHash("sha256").update(ctx.sessionKey).digest("hex")
      if (Object.keys(params).length !== Number(needsId)
          || (needsId && !/^[a-f0-9-]{36}$/.test(params.grantId))) throw new Error("Invalid grant arguments")
      const token = readFileSync(join(homedir(), ".pirlo-" + role), "utf8").trim()
      const session = createHmac("sha256", token).update(task).digest("hex")
      const path = "grants/" + params.grantId

      async function call(route, data) {
        const response = await fetch("http://127.0.0.1:18767/v1/" + route, {
          method: data ? "POST" : "GET", redirect: "error",
          headers: { Authorization: "Bearer " + token, "X-Pirlo-Session": session, "Content-Type": "application/json" },
          body: data && JSON.stringify(data),
          signal: AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])]),
        })
        if (!response.ok) throw new Error("Pirlo rejected request: " + response.status)
        return response.json()
      }

      let details
      if (name === "pirlo_list_access") {
        const catalog = await call("operations")
        details = { operation: role, description: catalog[role].description }
      } else if (name === "pirlo_execute") {
        const { result } = await call(path + "/execute", {})
        details = { result }
      } else {
        let grant
        if (name === "pirlo_request_access") {
          grant = await call("grants", {
            agent: role, task, operation: role, seconds: 120,
            purpose: role === "front" ? "Check simulated front door" : "Check simulated camera status",
          })
          await notify(ctx, grant)
        } else if (name === "pirlo_release_access") {
          grant = await call(path + "/release", {})
        } else {
          const until = Date.now() + 90_000
          do {
            grant = await call(path)
            if (!["requested", "approved", "provisioning"].includes(grant.state)) break
            await sleep(500, undefined, { signal })
          } while (Date.now() < until)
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
    const notify = reviewLinks(api)
    for (const name of Object.keys(tools)) api.registerTool(ctx => tool(ctx, name, notify), { name })
  },
}
