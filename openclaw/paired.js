import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHmac } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

// Paired mode. The owner pairs this OpenClaw gateway with a code from the Pirlo console; the
// plugin then reports the agents its runtime has configured, and each of them gets the same five
// tools. Which cells an agent may request (resource x operation, Ask or Automatic) is the
// owner's choice in Pirlo, never the plugin's or the model's.
//
// Identity comes from the runtime: the tool context's agent and session, and the tool call id.
// Tool input never names an agent, a session, a recipient or a decision.

export const descriptions = {
  pirlo_list_access: "List the services and operations the owner lets you request, each with its mode (ask: the owner "
    + "decides each time; auto: starts at once), its longest duration, how your code reaches the API, and any inputs: "
    + "values you supply with the request, such as which camera or device, with the options you may pick from.",
  pirlo_request_access: "Request one operation from pirlo_list_access, with values for its inputs. The owner sees those "
    + "values, and the grant opens only the routes they fill. With ask, this waits while the owner decides in "
    + "Pirlo; with auto it starts at once. Returns the grant's state: active, denied or timed_out.",
  pirlo_access_status: "Check one of your grants again, waiting up to 90 seconds for a pending decision.",
  pirlo_execute: "For MCP pass only grantId and arguments using exactly the listed keys and values. Otherwise run your own Python 3.12 code in the grant's OpenShell sandbox while it is active. Read the base URL, "
    + "routes, header and environment variable from pirlo_list_access. The variable holds a placeholder; OpenShell inserts "
    + "the real key only on the routes listed, and other routes return 403. Print what you need: up to 4,000 characters "
    + "of output come back.",
  pirlo_release_access: "Close one of your grants as soon as you are done with it.",
}
const grantId = { type: "string", description: "Pirlo grant ID from pirlo_request_access" }
export const parameters = {
  pirlo_list_access: { properties: {}, required: [] },
  pirlo_request_access: {
    properties: {
      resource: { type: "string", description: "Resource ID from pirlo_list_access. Optional when only one fits." },
      operation: { type: "string", description: "Operation ID from pirlo_list_access. Optional when only one fits." },
      purpose: { type: "string", description: "What you will do with it, shown to the owner (up to 160 characters)" },
      seconds: { type: "integer", description: "How long you need it, up to the listed maximum" },
      values: { type: "object", additionalProperties: { type: "string" },
        description: "Input name to value, from the operation's inputs in pirlo_list_access. Use an option's id." },
    },
    required: ["purpose"],
  },
  pirlo_access_status: { properties: { grantId }, required: ["grantId"] },
  pirlo_execute: {
    properties: {
      grantId,
      arguments: { type: "object", description: "MCP arguments from the approved operation. Never include code." },
      code: { type: "string", description: "Python 3.12 source to run in the sandbox, up to 8,192 characters (an emoji counts as two)" },
    },
    required: ["grantId"],
  },
  pirlo_release_access: { properties: { grantId }, required: ["grantId"] },
}
const pending = ["requested", "approved", "provisioning"]
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

// What the agent is told each turn: what Pirlo lets it reach, so it knows to ask Pirlo when the
// user asks about one of the owner's devices or accounts. Built from Pirlo's answer for this agent.
export function brief(cells) {
  const clean = (text, max) => String(text ?? "").replace(/[\p{C}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max)
  if (!cells.length)
    return "Pirlo is paired with this gateway, but the owner has not allowed you anything through it yet. If the user "
      + "asks about their own devices or accounts, tell them they can allow it in the Pirlo console under Agents."
  const lines = cells.slice(0, 40).map(c => {
    const asks = (c.inputs ?? []).map(i => clean(i.title, 40).toLowerCase()).filter(Boolean)
    const minutes = Math.max(1, Math.round((Number(c.seconds) || 60) / 60))
    return `- ${clean(c.service, 60)}: ${clean(c.title, 80)} (${c.mode === "auto" ? "starts at once" : "the owner approves each time"}`
      + `, up to ${minutes} min${asks.length ? "; you name the " + asks.join(" and ") : ""})`
  })
  return ["Pirlo holds the owner's keys for these services and is the only way you can reach them. You never see a key.",
    ...lines,
    "When the user asks about one of these, use Pirlo: pirlo_list_access for the details and options, pirlo_request_access "
      + "with a short purpose, pirlo_execute while the grant is active, then pirlo_release_access."].join("\n")
}

// The configured agent ids, from the host's own helper when it is available.
export async function agentIds(config) {
  try {
    const { listAgentIds } = await import("openclaw/plugin-sdk/agent-scope-runtime")
    return [...new Set(listAgentIds(config))]
  } catch {
    const agents = config?.agents ?? {}
    const ids = agents.entries ? Object.keys(agents.entries) : (agents.list ?? []).map(a => a?.id).filter(Boolean)
    return [...new Set(ids.length ? ids : ["main"])]
  }
}

// The agent a session key belongs to: OpenClaw keys sessions as agent:<id>:<rest>.
export function sessionAgent(key) {
  const match = /^agent:([^:]+):./.exec(key ?? "")
  return match?.[1]
}

export function paired(api, { base, ownerOrigin, config = api.pluginConfig ?? {}, execute = promisify(execFile) }) {
  let token
  let stateFile
  const name = config.gatewayName ?? "openclaw"
  if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) throw new Error("gatewayName must be 1 to 64 letters, digits, dots, dashes or underscores")

  // The session digest is keyed by the gateway token, so Pirlo never sees a session key.
  const digestOf = (kind, value) => createHmac("sha256", token).update(kind + ":" + value).digest("hex")

  async function call(route, { data, agent, session, callId, signal, timeout = 25_000, auth = true } = {}) {
    if (auth && !token) throw new Error("Pirlo is not paired yet. Ask the owner to pair this gateway.")
    const headers = { "Content-Type": "application/json" }
    if (auth) headers.Authorization = "Bearer " + token
    if (agent) headers["X-Pirlo-Agent"] = agent
    if (session) headers["X-Pirlo-Session"] = digestOf("session", session)
    if (callId) headers["X-Pirlo-Call"] = digestOf("call", callId)
    const response = await fetch(base + "/v1/" + route, {
      method: data ? "POST" : "GET", redirect: "error", headers, body: data && JSON.stringify(data),
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
    })
    if (!response.ok) throw new Error("Pirlo rejected request: " + response.status)
    return response.json()
  }

  // Pairs once with the owner's code, then keeps the gateway token in the plugin's state directory.
  async function ensurePaired(ctx) {
    stateFile = join(ctx.stateDir, "pirlo-gateway.json")
    try {
      token = JSON.parse(readFileSync(stateFile, "utf8")).token
      return true
    } catch {}
    const code = config.pairingCode ?? process.env.PIRLO_PAIRING_CODE
    if (!code) {
      ctx.logger.warn("Pirlo is not paired. Create a pairing code in the Pirlo console and set it as this plugin's pairingCode.")
      return false
    }
    const result = await call("pair", { data: { code, name }, auth: false })
    if (!/^[a-f0-9]{64}$/.test(result.token)) throw new Error("Pirlo returned an invalid gateway token")
    writeFileSync(stateFile, JSON.stringify({ gateway: result.gateway, token: result.token }), { mode: 0o600, flag: "wx" })
    token = result.token
    ctx.logger.info?.("Pirlo paired this gateway. The pairing code is used up and can be removed from the config.")
    return true
  }

  // Report the configured agents. Pirlo enrolls new ones with no access and removes ones that left.
  async function sync(ctx) {
    const agents = await agentIds(ctx.config)
    try {
      await call("agents", { data: { agents } })
    } catch (error) {
      ctx.logger.warn("Pirlo could not update its agent list: " + error.message)
    }
  }

  api.registerService({
    id: "pirlo-agents",
    reload: { configPrefixes: ["agents"] },
    async start(ctx) {
      if (await ensurePaired(ctx)) await sync(ctx)
    },
  })

  // Review links go to the session that started the work: the parent of a delegated agent, or
  // the agent's own session when it runs on its own. Nothing in tool input picks the recipient.
  const parents = new Map()
  const sent = new Set()
  api.on("subagent_spawned", (event, ctx) => {
    if (ctx.requesterSessionKey && event.childSessionKey) parents.set(event.childSessionKey, ctx.requesterSessionKey)
  })

  // A trusted terminal event for a session releases what it still holds, pending requests too.
  // Ordinary turn boundaries never do; grant expiry is the backstop when no terminal event comes.
  async function endSession(sessionKey, agent = sessionAgent(sessionKey)) {
    if (!token || !sessionKey || !agent) return
    try {
      await call("sessions/end", { data: {}, agent, session: sessionKey })
    } catch {
      api.logger.warn("Pirlo could not release an ended session's grants. They expire on their own.")
    }
  }
  api.on("subagent_ended", async event => {
    parents.delete(event.targetSessionKey)
    await endSession(event.targetSessionKey)
  })
  api.on("session_end", async (event, ctx) => {
    if (!["new", "reset", "deleted", "idle", "daily"].includes(event.reason)) return
    await endSession(event.sessionKey ?? ctx?.sessionKey, ctx?.agentId)
  })

  async function notify(ctx, grant, cell) {
    if (grant.state !== "requested" || sent.has(grant.id)) return
    if (!UUID.test(grant.id)) throw new Error("Invalid Pirlo request ID")
    const recipient = parents.get(ctx.sessionKey) ?? ctx.sessionKey
    const minutes = Math.max(1, Math.round(grant.requestedSeconds / 60))
    // The request's values as the device names them, such as which camera.
    const values = Object.entries(grant.scope?.values ?? {}).map(([k, v]) => grant.names?.[k] ?? v)
    const what = [cell?.title ?? grant.scope?.title ?? "access", ...values].join(" · ").replace(/[[\]()\n]/g, " ")
    const message = `${ctx.agentId} asks for "${what}" for ${minutes} min. `
      + `[Review #${grant.id.slice(-6)} in Pirlo](${ownerOrigin}/console/#grant/${grant.id})`
    sent.add(grant.id)
    try {
      await execute("openclaw", ["gateway", "call", "chat.inject", "--params",
        JSON.stringify({ sessionKey: recipient, message }), "--json"], { timeout: 15000 })
    } catch {
      sent.delete(grant.id)
      api.logger.warn("Pirlo could not post the review link. Check the Approvals view.")
    }
  }

  function tool(ctx, toolName) {
    const { properties, required } = parameters[toolName]
    return {
      name: toolName, label: toolName, description: descriptions[toolName],
      parameters: { type: "object", additionalProperties: false, properties, required },
      async execute(callId, input, signal) {
        const agent = ctx.agentId, session = ctx.sessionKey
        if (!agent || !session || typeof callId !== "string" || !callId) throw new Error("Pirlo needs an agent session")
        const keys = Object.keys(input ?? {})
        if (keys.some(k => !Object.hasOwn(properties, k)) || required.some(k => !(k in input))
            || ("grantId" in input && !UUID.test(input.grantId))
            || (toolName === "pirlo_execute" && ("code" in input) === ("arguments" in input))
            || ("code" in input && (typeof input.code !== "string" || input.code.length > 8192))
            || ("purpose" in input && (typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 160))
            || ("seconds" in input && !Number.isInteger(input.seconds))
            || ["resource", "operation"].some(k => k in input && typeof input[k] !== "string")
            || ("values" in input && (!input.values || typeof input.values !== "object" || Array.isArray(input.values)
              || Object.keys(input.values).length > 8 || Object.values(input.values).some(v => typeof v !== "string"))))
          throw new Error("Invalid Pirlo arguments")
        const as = { agent, session, signal }
        const settle = async (grant, seconds) => {
          const until = Date.now() + seconds * 1000
          while (pending.includes(grant.state) && Date.now() < until) {
            await sleep(500, undefined, { signal })
            grant = await call("grants/" + grant.id, as)
          }
          return grant
        }

        let details
        if (toolName === "pirlo_list_access") {
          const cells = await call("access", as)
          details = { access: cells.map(c => ({ resource: c.resource, service: c.service, operation: c.operation,
            title: c.title, description: c.description, mode: c.mode, maxSeconds: c.seconds,
            ...(c.expires ? { automaticUntil: new Date(c.expires).toISOString() } : {}),
            ...(c.mcp ? { mcp: c.mcp } : {}), baseUrl: c.baseUrl, header: c.header, credentialVariable: c.credentialVariable, routes: c.routes,
            ...(c.inputs ? { inputs: c.inputs } : {}) })) }
          if (!cells.length) details.note = "The owner has not allowed you anything yet."
        } else if (toolName === "pirlo_request_access") {
          const cells = (await call("access", as)).filter(c =>
            (!input.resource || c.resource === input.resource) && (!input.operation || c.operation === input.operation))
          let grant
          if (cells.length !== 1) {
            details = { error: cells.length ? "Several operations fit: name resource and operation."
              : "Nothing you may request fits. Call pirlo_list_access." }
          } else {
            const [cell] = cells
            const seconds = Math.min(input.seconds ?? 120, cell.seconds)
            try {
              grant = await call("grants", { ...as, callId, data: { resource: cell.resource, operation: cell.operation,
                purpose: input.purpose, seconds, ...(input.values ? { values: input.values } : {}) } })
            } catch (error) {
              // Values Pirlo refused: a missing or unknown input, a bad format, or one not on the device's list.
              if (!/: (400|422)$/.test(error.message)) throw error
              details = { error: error.message.endsWith("422")
                ? "A value is not on the device's list. Use an option id from pirlo_list_access; the owner can refresh the list with Check in Pirlo."
                : "Pirlo refused the request. Check the operation's inputs in pirlo_list_access: names, required ones and formats." }
            }
          }
          if (cells.length === 1 && grant) {
            const [cell] = cells
            await notify(ctx, grant, cell)
            // The owner has two minutes to decide; activation can take another minute.
            grant = await settle(grant, 190)
            details = { grantId: grant.id, state: grant.state, deadline: grant.deadline, resource: cell.resource,
              operation: cell.operation }
          }
        } else if (toolName === "pirlo_execute") {
          details = await call("grants/" + input.grantId + "/execute", { ...as, data: "arguments" in input ? { arguments: input.arguments } : { code: input.code }, timeout: 90_000 })
        } else {
          const grant = toolName === "pirlo_release_access"
            ? await call("grants/" + input.grantId + "/release", { ...as, data: {} })
            : await settle(await call("grants/" + input.grantId, as), 90)
          details = { grantId: grant.id, state: grant.state, deadline: grant.deadline }
        }
        return { content: [{ type: "text", text: JSON.stringify(details) }], details }
      },
    }
  }

  for (const toolName of Object.keys(descriptions)) api.registerTool(ctx => tool(ctx, toolName), { name: toolName })

  // Each turn that may call Pirlo's tools, say what Pirlo offers this agent. The answer changes only
  // when the owner changes a rule, so it is kept for 30 seconds and goes in the stable system context.
  const briefs = new Map()
  api.on("before_prompt_build", async (_event, ctx) => {
    const agent = ctx?.agentId, session = ctx?.sessionKey
    if (!token || !agent || !session) return
    if (ctx.toolAuthority && !ctx.toolAuthority.allows("pirlo_list_access")) return
    let kept = briefs.get(agent)
    if (!kept || Date.now() - kept.at > 30_000) {
      try {
        kept = { at: Date.now(), text: brief(await call("access", { agent, session, timeout: 5000 })) }
      } catch {
        return
      }
      briefs.set(agent, kept)
    }
    ctx.toolAuthority?.assertActive?.()
    return { appendSystemContext: kept.text }
  }, { requiresToolAuthority: true })
  return { ensurePaired, sync, endSession, notify, parents }
}
