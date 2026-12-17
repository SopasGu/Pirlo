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

function tool(ctx, name) {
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
    api.on("subagent_spawned", (event, ctx) => {
      console.log("PIRLO spawn", event.childSessionKey, ctx.requesterSessionKey)
    })
    api.on("before_tool_call", (event, ctx) => {
      if (event.toolName.startsWith("pirlo_"))
        console.log("PIRLO hook", event.toolName, ctx.agentId, ctx.sessionKey)
    })
    for (const name of Object.keys(tools)) api.registerTool(ctx => tool(ctx, name), { name })
  },
}
