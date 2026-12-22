import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createHmac } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

// Paired mode. The owner pairs this OpenClaw gateway with a code from the Pirlo console; the
// plugin then reports the agents its runtime has configured, and each of them gets the same five
// tools. Which cells an agent may request (resource x operation, Ask or Automatic) is the
// owner's choice in Pirlo, never the plugin's or the model's.
//
// Identity comes from the runtime: the tool context's agent and session, and the tool call id.
// Tool input never names an agent, a session, a recipient or a decision.

export const descriptions = {
  pirlo_run: "The usual way to use Pirlo for a one-off task: request one operation, wait while the owner decides, run your "
    + "Python 3.12 code (or MCP arguments, or JavaScript for a website login) in the grant's OpenShell sandbox, then close the grant. Returns the output, "
    + "or what to tell the user if it did not run. Read routes, inputs and options from pirlo_list_access first. "
    + "To return a file, such as an image or a report, save it in the folder named by the PIRLO_OUT environment variable: up to 5 files, 3 MB in all. They come back as paths in your workspace that you can send to the user.",
  pirlo_list_access: "List what you can request through Pirlo: each operation with its mode (ask: the owner approves each "
    + "time; auto: starts at once; first: never asked before, the owner decides), its longest duration, how your code "
    + "reaches the API or website, and any inputs: values you supply, such as which camera or device, with the options to pick from.",
  pirlo_request_access: "Request one operation and wait while the owner decides. For longer work that needs several "
    + "runs; for a one-off task use pirlo_run. Returns the grant's state: active, denied or timed_out.",
  pirlo_access_status: "Check one of your grants again, waiting up to 90 seconds for a pending decision.",
  pirlo_execute: "For MCP pass only grantId and arguments using exactly the listed keys and values. For an operation with a browser, run JavaScript with a signed-in Playwright `page`. Otherwise run your own Python 3.12 code in the grant's OpenShell sandbox while it is active. Read the base URL, "
    + "routes, header and headerValue from pirlo_list_access. headerValue is Python: copy it exactly, including any \"Bearer \" "
    + "in it. The environment variable it reads holds a placeholder; OpenShell inserts "
    + "the real key only on the routes listed, and other routes return 403. Print what you need: up to 4,000 characters "
    + "of output come back. " + "To return a file, such as an image or a report, save it in the folder named by the PIRLO_OUT environment variable: up to 5 files, 3 MB in all. They come back as paths in your workspace that you can send to the user.",
  pirlo_release_access: "Close one of your grants as soon as you are done with it.",
}
const grantId = { type: "string", description: "Pirlo grant ID from pirlo_request_access" }
// One value, a list of values to try in one grant, or "*" when you must find the value: the owner sees which.
const values = { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
  description: "Input name to value, from the operation's inputs in pirlo_list_access. Use an option's id. "
    + "A route that uses an input opens only for the values you name here. To try several, give a list of up to 20; "
    + "if neither the user nor the options tell you the value, give \"*\" for any. The owner always approves a list "
    + "or \"*\" themselves." }
const CODE = "Python 3.12 source, or JavaScript when the operation lists a browser, up to 8,192 characters (an emoji counts as two)."
export const parameters = {
  pirlo_list_access: { properties: {}, required: [] },
  pirlo_run: {
    properties: {
      resource: { type: "string", description: "Resource ID from pirlo_list_access. Optional when only one fits." },
      operation: { type: "string", description: "Operation ID from pirlo_list_access. Optional when only one fits." },
      purpose: { type: "string", description: "What you will do with it, shown to the owner (up to 160 characters)" },
      seconds: { type: "integer", description: "How long you need it, up to the listed maximum" },
      values,
      arguments: { type: "object", description: "MCP arguments from the operation. Never include code." },
      code: { type: "string", description: CODE + " Print what you need." },
    },
    required: ["purpose"],
  },
  pirlo_request_access: {
    properties: {
      resource: { type: "string", description: "Resource ID from pirlo_list_access. Optional when only one fits." },
      operation: { type: "string", description: "Operation ID from pirlo_list_access. Optional when only one fits." },
      purpose: { type: "string", description: "What you will do with it, shown to the owner (up to 160 characters)" },
      seconds: { type: "integer", description: "How long you need it, up to the listed maximum" },
      values,
    },
    required: ["purpose"],
  },
  pirlo_access_status: { properties: { grantId }, required: ["grantId"] },
  pirlo_execute: {
    properties: {
      grantId,
      arguments: { type: "object", description: "MCP arguments from the approved operation. Never include code." },
      code: { type: "string", description: CODE },
    },
    required: ["grantId"],
  },
  pirlo_release_access: { properties: { grantId }, required: ["grantId"] },
}
const BROWSER = "JavaScript. `page` is a Playwright page, signed in and open on `start`; `context` and `require` are there too. "
  + "Use await, print with console.log or return a value, and save files under process.env.PIRLO_OUT. One run takes up to 60 "
  + "seconds. Only `hosts` load."
// Longer than Pirlo lets any run take, a website's browser included.
const RUN_TIMEOUT = 130_000
const pending = ["requested", "approved", "provisioning"]
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

// What the agent is told each turn: what Pirlo can reach for it, so it turns to Pirlo when the user
// asks about one of the owner's services instead of looking for keys or calling the service itself.
// Everything in it comes from Pirlo's answer for this agent, which comes from the service files.
// Standing guidance OpenClaw puts in the system prompt whenever Pirlo's tools are callable. It needs no
// access to the conversation, so it works for every owner; the per-turn note below adds this agent's
// services when the owner also grants conversation access.
export const GUIDANCE = "Pirlo holds the owner's keys for some of their own services, such as home devices, accounts and website logins. "
  + "It is the only way you can reach those services. When the user asks about one of the owner's own devices, "
  + "accounts or services, check Pirlo first, before local files, notes, memory or the network: call "
  + "pirlo_list_access. Do not look for keys, log in, or call those services directly. For a one-off task, call "
  + "pirlo_run with { resource, operation, purpose, code } using the IDs, routes, base URL, header and headerValue "
  + "from pirlo_list_access (and values for any inputs); it waits for the owner, runs your Python once in "
  + "a sandbox and closes the grant. If Pirlo does not give access, tell the user what its `next` field says; there "
  + "is nothing to troubleshoot on this machine.\n"
  + "Each run asks the owner, so get it right the first time:\n"
  + "- Do the whole task in one pirlo_run: read, act and fetch in the same code.\n"
  + "- The sandbox has the Python standard library only: use urllib, not requests.\n"
  + "- Send the listed header with headerValue exactly as listed. It is Python code that reads a placeholder, and some "
  + "services need the \"Bearer \" in it. Never print it or put it anywhere else in a request.\n"
  + "- Save files to the folder in the PIRLO_OUT environment variable; they come back as paths you can send.\n"
  + "- Name every input the routes use in values. A grant opens only the values it names: to try several, give a "
  + "list; to find a value nobody knows, give \"*\". Never loop over values the grant did not name.\n"
  + "- An operation with a `browser` is a website the owner has an account on. Pirlo signs in for you: write "
  + "JavaScript, not Python, and use `page`, a Playwright page that is already signed in. Never ask the user for the "
  + "password, and never fill in a sign-in form.\n"
  + "- Before you run, read the pirlo skill if it is available."

// The header's value as Python the agent can copy. A bearer token needs the word Bearer in front of its
// placeholder: OpenShell replaces only the placeholder.
export const headerValue = (scheme, variable) =>
  (scheme === "bearer" ? '"Bearer " + ' : "") + "os.environ[" + JSON.stringify(variable) + "]"

export const NOTHING = "Pirlo is paired with this gateway, but the owner has not allowed you anything through it. If the "
  + "user asks about their own devices or accounts, tell them they can allow it in the Pirlo console under Agents. "
  + "There is nothing to troubleshoot on this machine."
const MODES = { ask: "owner approves", auto: "starts at once", first: "first request, owner decides" }
const clean = (text, max) => String(text ?? "").replace(/[\p{C}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max)

export function brief(cells) {
  if (!cells.length) return NOTHING
  const services = new Map()
  for (const c of cells) {
    const key = c.resource
    if (!services.has(key)) services.set(key, { name: clean(c.service, 60), about: clean(c.about, 160).replace(/[.\s]+$/, ""), ops: [] })
    const asks = (c.inputs ?? []).map(i => clean(i.title, 40).toLowerCase()).filter(Boolean)
    services.get(key).ops.push(`${clean(c.title, 60)} (${MODES[c.mode] ?? "owner approves"}${asks.length ? "; you name the " + asks.join(" and ") : ""})`)
  }
  // Past a size that stays cheap every turn, name the services only; the details are one call away.
  const many = services.size > 12 || cells.length > 40
  const lines = [...services.values()].slice(0, 40).map(s => many ? `- ${s.name}${s.about ? ": " + s.about : ""}`
    : `- ${s.name}${s.about ? ": " + s.about : ""}. ${s.ops.join("; ")}`)
  return ["Pirlo holds the owner's keys for these services. It is the only way you can reach them: do not look for keys, "
      + "log in, or call these services directly.",
    ...lines,
    "When the user asks about one of these, use Pirlo. For a one-off task call pirlo_run with the operation, a short purpose "
      + "and your code; it waits for the owner's approval, runs and closes. pirlo_list_access has each operation's routes, "
      + "inputs and options."].join("\n")
}

// What to tell the user when Pirlo did not give access, by HTTP status or grant state. Each says what
// happened and what to do next, so the agent does not go looking for the cause on its own machine.
const SIGNIN = "Pirlo could not sign in to the website, so nothing ran. "
export const NEXT = {
  400: "Pirlo refused this request as written. Use IDs and option ids from pirlo_list_access; a list holds up to 20 "
    + "values, and \"*\" means any value. Fix it and request again.",
  422: "A value is not on the device's list. Use an option id from pirlo_list_access, or \"*\" for any listed option.",
  403: "The owner has not allowed this. Tell the user; they can change it in Pirlo under Agents. Do not retry.",
  409: "Pirlo cannot use this key right now: it changed, its certificate changed, or the grant ended. Tell the user to "
    + "check the Vault in Pirlo, or request again if the grant ended.",
  423: "This grant is already running code: one run at a time. Wait for that result, then run again with the same grant.",
  429: "A first request for this is already waiting for the owner. Tell the user to answer it in Pirlo.",
  denied: "The owner denied this request. Tell the user; do not ask for the same thing again unless they say so.",
  timed_out: "The owner did not answer in time. Tell the user the request expired; they can approve the next one in Pirlo.",
  closed: "The grant closed before it was used. Request again if the user still needs it.",
  requested: "The owner has not answered yet. Tell the user it is waiting for them in Pirlo; check again with pirlo_access_status.",
  approved: "Approved and still starting. Check again with pirlo_access_status.",
  provisioning: "Approved and still starting. Check again with pirlo_access_status.",
  // Why Pirlo could not sign in to a website after the owner approved. The agent cannot fix any of these.
  signin_password_rejected: SIGNIN + "It refused the saved user name or password. Tell the user to update the password in Pirlo "
    + "under Vault. Do not request it again before that, and do not ask them to send you the password.",
  signin_needs_code: SIGNIN + "It asked for a code or another check, which Pirlo cannot answer. Tell the user; do not retry.",
  signin_unreachable: SIGNIN + "It did not answer. Tell the user; you may request once more later.",
  signin_upstream_error: SIGNIN + "It answered with an error. Tell the user; you may request once more later.",
  signin: SIGNIN + "Tell the user to open this login in Pirlo under Vault and tap Check, which says what to fix. Do not retry before that.",
  unreachable: "Pirlo did not answer. Tell the user Pirlo is unreachable from this gateway; there is nothing to fix here.",
}

// A run's files, saved where the agent can send them: a new folder per run inside its workspace, which
// OpenClaw allows as a media source. Names were checked by Pirlo; they are checked again here.
export function saveFiles(files, workspaceDir, grantId, now = Date.now()) {
  if (!files?.length) return {}
  const listed = files.map(({ name, type, size }) => ({ name, type, size }))
  if (!workspaceDir) return { files: listed, next: "Pirlo returned files, but this agent has no workspace to save them in." }
  const root = realpathSync(workspaceDir)
  const folder = join(root, "pirlo-files", `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${String(grantId).slice(0, 8)}`)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  if (!realpathSync(folder).startsWith(root + sep)) throw new Error("Pirlo file folder is outside the workspace")
  const saved = files.map(({ name, type, size, data }) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name)) throw new Error("Invalid file name from Pirlo")
    const path = join(folder, name)
    writeFileSync(path, Buffer.from(data, "base64"), { flag: "wx", mode: 0o600 })
    return { path, type, size }
  })
  return { files: saved, filesNext: "To show a file to the user, attach it by its path, for example a line MEDIA:<path> in your reply." }
}

// What came back from a run, ready for the agent: files saved, a hint when the text was cut.
function ranResult(ran, workspaceDir, grantId) {
  const { files, ...rest } = ran
  const saved = saveFiles(files, workspaceDir, grantId)
  return { ...rest, ...saved,
    ...(ran.truncated ? { outputNext: "The output was cut to 4,000 characters, start and end kept. Print less, or save "
      + "longer data as a file in PIRLO_OUT." } : {}) }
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
    if (!response.ok) {
      // Pirlo may say why it refused, in fixed words about the request. Pass that on so the agent can fix it.
      const reason = await response.json().then(b => typeof b?.reason === "string" ? b.reason.slice(0, 400) : undefined, () => undefined)
      throw Object.assign(new Error("Pirlo rejected request: " + response.status), { status: response.status, ...(reason ? { reason } : {}) })
    }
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
    const values = Object.entries(grant.scope?.values ?? {}).map(([k, v]) =>
      grant.names?.[k] ?? (v === "*" ? "any " + k : [].concat(v).join(", ")))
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
            || (["pirlo_execute", "pirlo_run"].includes(toolName) && ("code" in input) === ("arguments" in input))
            || ("code" in input && (typeof input.code !== "string" || input.code.length > 8192))
            || ("purpose" in input && (typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 160))
            || ("seconds" in input && !Number.isInteger(input.seconds))
            || ["resource", "operation"].some(k => k in input && typeof input[k] !== "string")
            || ("values" in input && (!input.values || typeof input.values !== "object" || Array.isArray(input.values)
              || Object.keys(input.values).length > 8 || Object.values(input.values).some(v => typeof v !== "string"
                && !(Array.isArray(v) && v.length <= 20 && v.every(one => typeof one === "string"))))))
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

        // Request one operation and wait while the owner decides. Returns the grant and its cell, or the
        // details to hand back when Pirlo did not take the request.
        async function obtain() {
          const all = await call("access", as)
          const cells = all.filter(c => (!input.resource || c.resource === input.resource)
            && (!input.operation || c.operation === input.operation))
          if (cells.length !== 1) return { details: cells.length
            ? { error: "Several operations fit: name resource and operation.",
              fits: cells.map(c => ({ resource: c.resource, operation: c.operation, service: c.service, title: c.title })) }
            : { error: "Nothing you may request fits.", next: all.length ? "Pick one of the operations in pirlo_list_access." : NOTHING } }
          const [cell] = cells
          let grant
          try {
            grant = await call("grants", { ...as, callId, data: { resource: cell.resource, operation: cell.operation,
              purpose: input.purpose, seconds: Math.min(input.seconds ?? (cell.browser ? 300 : 120), cell.seconds), ...(input.values ? { values: input.values } : {}) } })
          } catch (error) {
            if (error.status === 422) return { details: { error: error.reason ?? "A value is not on the device's list.",
              next: "Use an option id from pirlo_list_access. If the one the user means is missing, tell them to tap Check on that key in Pirlo to refresh the list." } }
            if (error.status === 400) return { details: { error: error.reason ?? "Pirlo refused the request's inputs.",
              next: "Fix the values and request again. Each input takes one value, a list of up to 20, or \"*\" for any value." } }
            throw error
          }
          await notify(ctx, grant, cell)
          // The owner has two minutes to decide; activation can take another minute, or two with a website sign-in.
          return { grant: await settle(grant, cell.browser ? 270 : 190), cell }
        }
        const outcome = grant => ({ grantId: grant.id, state: grant.state, deadline: grant.deadline,
          ...(grant.state === "active" ? {} : { ...(grant.reason?.startsWith("signin_") ? { reason: grant.reason } : {}),
            next: grant.reason?.startsWith("signin_") ? NEXT[grant.reason] ?? NEXT.signin : NEXT[grant.state] ?? NEXT.closed }) })
        // Routes that use an input this request did not name stay closed. Say so with the grant, so the agent asks
        // again with the value instead of guessing why its call was refused.
        const unopened = cell => {
          const named = Object.keys(input.values ?? {})
          const missing = (cell.inputs ?? []).map(i => i.name).filter(k => !named.includes(k))
          const closed = (cell.routes ?? []).filter(r => missing.some(k => r.path.includes(`{${k}}`)))
          return closed.length ? { notOpened: closed.map(r => r.method + " " + r.path),
            next: `These routes stay closed because the request named no ${missing.filter(k => closed.some(r => r.path.includes(`{${k}}`))).join(" or ")}. `
              + "To use them, release this grant and request again with values set to an option id from pirlo_list_access." } : {}
        }

        let details
        try {
          if (toolName === "pirlo_list_access") {
            const cells = await call("access", as)
            details = { access: cells.map(c => ({ resource: c.resource, service: c.service, ...(c.about ? { about: c.about } : {}),
              operation: c.operation, title: c.title, description: c.description, mode: c.mode, maxSeconds: c.seconds,
              ...(c.expires ? { automaticUntil: new Date(c.expires).toISOString() } : {}),
              ...(c.mcp ? { mcp: c.mcp } : {}), baseUrl: c.baseUrl,
              // A website login has nothing to authenticate with: the browser is signed in already.
              ...(c.browser ? { browser: { ...c.browser, code: BROWSER } } : { header: c.header, credentialVariable: c.credentialVariable, ...(c.mcp ? {} : { headerValue: headerValue(c.scheme, c.credentialVariable) }) }),
              routes: c.routes,
              ...(c.inputs ? { inputs: c.inputs } : {}) })) }
            if (!cells.length) details.next = NOTHING
          } else if (toolName === "pirlo_request_access" || toolName === "pirlo_run") {
            const got = await obtain()
            if (got.details) details = got.details
            else if (toolName === "pirlo_request_access" || got.grant.state !== "active")
              details = { ...outcome(got.grant), resource: got.cell.resource, operation: got.cell.operation,
                ...(got.grant.state === "active" ? unopened(got.cell) : {}) }
            else {
              // One-off: run once, then always close the grant, whatever the run did.
              try {
                const ran = await call("grants/" + got.grant.id + "/execute", { ...as, timeout: RUN_TIMEOUT,
                  data: "arguments" in input ? { arguments: input.arguments } : { code: input.code } })
                details = { grantId: got.grant.id, ...ranResult(ran, ctx.workspaceDir, got.grant.id), state: "done", ...unopened(got.cell) }
              } finally {
                await call("grants/" + got.grant.id + "/release", { ...as, data: {} }).catch(() => {})
              }
            }
          } else if (toolName === "pirlo_execute") {
            details = ranResult(await call("grants/" + input.grantId + "/execute", { ...as, data: "arguments" in input ? { arguments: input.arguments } : { code: input.code }, timeout: RUN_TIMEOUT }),
              ctx.workspaceDir, input.grantId)
          } else {
            const grant = toolName === "pirlo_release_access"
              ? await call("grants/" + input.grantId + "/release", { ...as, data: {} })
              : await settle(await call("grants/" + input.grantId, as), 90)
            details = toolName === "pirlo_release_access" ? { grantId: grant.id, state: grant.state, deadline: grant.deadline } : outcome(grant)
          }
        } catch (error) {
          // Pirlo answered with a refusal: say what it means and what to do, instead of an exception the
          // agent would try to debug. Failures to reach Pirlo at all are said plainly too.
          if (error.status) details = { error: "Pirlo refused this call (" + error.status + ").", next: NEXT[error.status] ?? NEXT.closed }
          else if (["TypeError", "TimeoutError"].includes(error.name) && token) details = { error: "Pirlo did not answer.", next: NEXT.unreachable }
          else throw error
        }
        return { content: [{ type: "text", text: JSON.stringify(details) }], details }
      },
    }
  }

  for (const toolName of Object.keys(descriptions)) api.registerTool(ctx => tool(ctx, toolName),
    { name: toolName, ...(toolName === "pirlo_list_access" ? { promptGuidance: GUIDANCE } : {}) })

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
