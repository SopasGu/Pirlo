import { createServer, type IncomingMessage } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { digest, serviceById, services, ServiceDef, type Binding, type Operation } from "./catalog.ts"
import { Controller, fields } from "./controller.ts"
import { AUTOMATIC_HOURS, PAIRING_SECONDS, type Agent, type Gateway } from "./agents.ts"
import { Failure, Store } from "./store.ts"
import { consoleBuild, serveConsole, serveDrop } from "./console.ts"
import { dropConfig, ownerConfig, verifyOwner, type OwnerConfig } from "./owner.ts"
import { Relay, relayConfig } from "./relay.ts"
import { discover as lanDiscover, inspect as lanInspect } from "./lan.ts"
import { privateIPv4 } from "./vault.ts"
import { tailnetAddress } from "./listen.ts"
import { EXECUTE_BODY_LIMIT, KEY_BODY_LIMIT, LOGIN_BODY_LIMIT, readJson as body } from "./http.ts"
import { Registry } from "./registry.ts"
import { Push, type Post } from "./push.ts"

import type { Runtime } from "./controller.ts"

// What the server needs from the LAN, so a test can stand in for real consoles.
export interface Seams { discover: typeof lanDiscover, inspect: typeof lanInspect, post?: Post }

// The whole controller process: configuration from `env`, sandboxes and keys through `runtime`.
export async function start(env: NodeJS.ProcessEnv, runtime: Runtime, seams: Seams = { discover: lanDiscover, inspect: lanInspect }) {
  const { PIRLO_OWNER_TOKEN: owner, PIRLO_CLIENT_TOKEN: client, PIRLO_DB: path } = env
  const identity = ownerConfig(env)
  const drop = dropConfig(env, identity)
  const relaySettings = relayConfig(env)
  const tailnet = tailnetAddress(env)
  const valid = (s?: string) => !!s && /^[a-f0-9]{64}$/.test(s)
  if (!path || !client || !valid(client) || owner === client || (!identity && !valid(owner)))
    throw new Error("Set PIRLO_DB, a client token and a separate owner authentication method")

  // The API port. Tests that run beside the plugin's own tests pick another one.
  const port = Number(env.PIRLO_PORT ?? 18767)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid PIRLO_PORT")

  // Paired mode: OpenClaw gateways pair with a code and the owner sets each agent's rules.
  // It replaces the legacy per-operation worker tokens; a controller runs one or the other.
  const paired = env.PIRLO_PAIRED === "1"
  process.umask(0o077)
  const store = new Store(path)
  // Services the owner registered from the catalog join the configured ones before the Vault starts.
  // Legacy lab worker tokens bind to the one configured service, so they keep the catalog closed.
  const legacy = services.length === 1 && Object.keys(services[0].operations)
    .some(role => env["PIRLO_" + role.toUpperCase() + "_TOKEN"])
  const registry = new Registry(store, Date.now, legacy).load()
  const controller = new Controller(store, runtime, Date.now, paired, relaySettings && new Relay(relaySettings))
  registry.attach(controller)
  // Alerts to the owner's devices when a request waits. The contact goes to the push services in
  // each signed request, as they require; it should not identify the owner.
  const contact = env.PIRLO_PUSH_CONTACT ?? "https://github.com/SopasGu/Pirlo"
  if (!/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(contact)) throw new Error("Invalid PIRLO_PUSH_CONTACT")
  const push = new Push(store, Date.now, seams.post, contact)
  controller.requested = g => {
    const agent = g.asserted.agent ?? "An agent"
    const first = g.policy?.mode === "first" ? "First request: " : ""
    const several = ServiceDef.broad(g.scope.values) ? " · several values" : ""
    void push.send({ title: `${agent} is asking`, body: `${first}${g.scope.title} · ${g.scope.service}${several}`,
      url: "/console/#grant/" + g.id, tag: g.id })
  }
  const hash = (s: string) => createHash("sha256").update(s).digest()
  const credentials = { owner: owner && hash("Bearer " + owner), client: hash("Bearer " + client) }
  const workers = new Map<Operation, Buffer>()
  const used = new Set([owner, client])
  // Legacy lab workers: one static token per operation of the single service.
  for (const role of services.length === 1 ? Object.keys(services[0].operations) : []) {
    const token = env["PIRLO_" + role.toUpperCase() + "_TOKEN"]
    if (!token) continue
    if (paired) throw new Error("Paired mode does not accept legacy worker tokens")
    if (!/^[a-f0-9]{64}$/.test(token) || used.has(token)) throw new Error("Invalid worker credential")
    used.add(token)
    workers.set(role, hash("Bearer " + token))
  }

  // The owner's view of paired gateways, agents, rules and their history.
  function agentsView() {
    const agents = controller.agents!
    return { gateways: agents.gateways(), agents: agents.agents(), rules: agents.rules(), resources: controller.resources(),
      audit: agents.history(), automaticHours: AUTOMATIC_HOURS, pairingSeconds: PAIRING_SECONDS, firstAsk: agents.firstAsk() }
  }

  // What one agent may ask for: every cell set to Ask or Automatic, and while first-time asks are on,
  // every cell not decided yet ("first": the owner decides when it asks). Never is left out. So is a
  // resource that cannot be used right now (a changed key). Each cell carries what its code needs.
  function access(agent: Agent) {
    const agents = controller.agents!
    const set = agents.rules().filter(r => r.agent === agent.id)
    const open = agents.firstAsk() ? controller.resources().flatMap(res => Object.entries(res.operations)
      .filter(([op]) => !set.some(r => r.resource === res.resource && r.operation === op))
      .map(([op, o]) => ({ resource: res.resource, operation: op, mode: "first" as const, seconds: o.maxSeconds, expires: undefined }))) : []
    return [...set.filter(r => r.mode !== "never"), ...open].flatMap(r => {
      let binding: Binding
      try {
        binding = controller.binding(r.resource)
      } catch {
        return []
      }
      const service = serviceById(binding.service)
      const operation = service.operations[r.operation]
      if (!operation) return []
      const info = service.info(binding)
      // Values the agent supplies with its request, and for a listed input the values it may pick from.
      const inputs = operation.inputs.map(k => {
        const spec = service.inputs[k]
        const list = spec.choices ? controller.vault?.get(r.resource).lists?.[k]?.options ?? [] : undefined
        return { name: k, title: spec.title, required: service.required(r.operation, k), format: spec.format, ...(list ? { options: list } : {}) }
      })
      return [{ resource: r.resource, service: info.title,
        about: binding.web ? `The owner's account on ${new URL(binding.web.start).host}, used through a signed-in browser.` : service.description,
        operation: r.operation, title: operation.title,
        ...(operation.mcp ? { mcp: { tool: operation.mcp.tool, arguments: operation.mcp.arguments } } : {}),
        description: operation.description, mode: r.mode, seconds: r.seconds, expires: r.expires,
        baseUrl: info.url, header: info.header, credentialVariable: info.reference,
        ...(info.scheme ? { scheme: info.scheme } : {}),
        ...(binding.web ? { browser: { start: binding.web.start, hosts: binding.web.hosts } } : {}),
        routes: service.routes(r.operation, binding), ...(inputs.length ? { inputs } : {}) }]
    })
  }

  // A paired gateway speaks for its own enrolled agents. The agent and session come from the
  // plugin's runtime, never from the model; see agents.ts for this trust boundary.
  async function gatewayRoute(req: IncomingMessage, url: string, gateway: Gateway) {
    const agents = controller.agents!
    if (req.method === "POST" && url === "/v1/agents") return agents.sync(gateway, await body(req))
    const agent = agents.enrolled(gateway, String(req.headers["x-pirlo-agent"] ?? ""))
    if (req.method === "GET" && url === "/v1/access") return access(agent)
    const session = req.headers["x-pirlo-session"]
    if (typeof session !== "string" || !/^[a-f0-9]{64}$/.test(session)) throw new Failure(401)
    const clientId = "gw/" + gateway.id + "/" + agent.id + "/" + digest(session)
    if (req.method === "POST" && url === "/v1/sessions/end") {
      fields(await body(req), [])
      controller.endSession(clientId)
      return { ended: true }
    }
    if (req.method === "POST" && url === "/v1/grants") {
      // One request per tool call: a retry of the same call returns the same grant.
      const call = req.headers["x-pirlo-call"]
      if (typeof call !== "string" || !/^[^\p{C}]{1,200}$/u.test(call)) throw new Failure(400)
      const data = await body(req)
      fields(data, ["purpose", "seconds", "operation", "resource", "values"])
      return controller.request({ ...data, agent: agent.name, task: digest([agent.id, session, call]) }, clientId, agent)
    }
    const match = /^\/v1\/grants\/([0-9a-f-]{36})(?:\/(release|execute))?$/.exec(url)
    if (!match) throw new Failure(404)
    const [, id, action] = match
    controller.assigned(id, clientId)
    if (req.method === "GET" && !action) return controller.status(id)
    if (req.method !== "POST" || !action) throw new Failure(405)
    if (action === "execute") return controller.execute(id, clientId, await body(req, EXECUTE_BODY_LIMIT))
    fields(await body(req), [])
    return controller.close(id, "released")
  }

  // One TLS handshake with a private address the owner picked: the certificate, nothing sent.
  async function inspectDevice(data: unknown) {
    fields(data, ["host", "port"])
    const { host, port } = data
    const ports = (controller.vault?.adapters ?? []).filter(a => a.spec.vault!.hosts === "private-ip").flatMap(a => a.spec.vault!.ports)
    if (typeof host !== "string" || !privateIPv4(host) || typeof port !== "number" || !ports.includes(port)) throw new Failure(400)
    try {
      return await seams.inspect(host, port)
    } catch {
      return { unreachable: true }
    }
  }

  // The desktop key page's whole API: what is waiting, and one key for it.
  async function dropRoute(req: IncomingMessage) {
    if (req.url !== "/v1/drop" || !controller.vault) throw new Failure(404)
    if (req.method === "GET") return controller.vault.dropView()
    if (req.method !== "POST") throw new Failure(405)
    return controller.vault.dropKey(await body(req, KEY_BODY_LIMIT))
  }

  async function route(req: IncomingMessage, verified: boolean) {
    const url = req.url ?? ""
    const bearer = req.headers.authorization ?? ""
    const auth = hash(bearer)
    const isOwner = verified || (!!credentials.owner && timingSafeEqual(auth, credentials.owner))
    // Pairing is the one unauthenticated call: the short-lived code is the credential.
    if (req.method === "POST" && url === "/v1/pair" && !isOwner) {
      if (!controller.agents) throw new Failure(404)
      return controller.agents.pair(await body(req))
    }
    const gateway = !isOwner && bearer.startsWith("Bearer ") ? controller.agents?.gateway(bearer.slice(7)) : undefined
    if (gateway) return gatewayRoute(req, url, gateway)
    const worker = [...workers].find(([, key]) => timingSafeEqual(auth, key))?.[0]
    if (!worker && !isOwner && !timingSafeEqual(auth, credentials.client)) throw new Failure(401)
    const session = req.headers["x-pirlo-session"]
    if (worker && (typeof session !== "string" || !/^[a-f0-9]{64}$/.test(session))) throw new Failure(401)
    const clientId = worker ? "openclaw/" + worker + "/" + digest(session) : "lab"
    // The legacy single-service view: its one resource, when there is exactly one.
    const primary = services.length === 1 ? services[0] : undefined
    let binding: Binding | undefined
    try {
      binding = controller.binding(controller.defaultResource())
    } catch {}
    const operations = primary?.catalogFor(binding) ?? {}
    if (req.method === "GET" && url === "/v1/console") {
      if (!isOwner) throw new Failure(403)
      const grants = controller.store.all().map(g => ({ ...controller.status(g.id), step: controller.steps.get(g.id) ?? null }))
      return { build: consoleBuild, grants, activity: controller.store.history(), operations, service: primary?.title ?? "Pirlo",
        services: services.map(s => ({ id: s.id, title: s.title, vault: !!s.spec.vault, operations: s.operations })),
        roles: [...workers.keys()], vault: controller.vault?.view() ?? null,
        agents: controller.agents ? agentsView() : null, catalog: registry.view(), keyPage: drop?.origin ?? null, now: Date.now() }
    }
    if (url.startsWith("/v1/catalog")) {
      if (!isOwner) throw new Failure(403)
      return registry.route(req.method, url, limit => body(req, limit))
    }
    // One step for the owner: the website, the user name and the password.
    if (url === "/v1/logins") {
      if (!isOwner) throw new Failure(403)
      if (req.method !== "POST") throw new Failure(405)
      return registry.login(await body(req, LOGIN_BODY_LIMIT))
    }
    if (req.method === "GET" && url === "/v1/operations") {
      if (!primary) throw new Failure(404)
      return { service: primary.info(binding), operations: worker ? { [worker]: operations[worker] } : operations }
    }
    const vault = /^\/v1\/vault(?:\/([0-9a-f-]{36})\/(rotate|test|remove|fields|trust|choices|login)|\/(discover|inspect|drop|drop\/close))?$/.exec(url)
    if (vault) {
      if (!isOwner) throw new Failure(403)
      if (!controller.vault) throw new Failure(404)
      const [, item, action, setup] = vault
      if (req.method === "GET" && setup === "discover") return { devices: await seams.discover() }
      if (req.method === "GET" && !item && !setup) return controller.vault.view()
      if (req.method !== "POST") throw new Failure(405)
      const data = await body(req, action === "login" ? LOGIN_BODY_LIMIT
        : action === "rotate" || !item && !setup ? KEY_BODY_LIMIT : undefined)
      if (setup === "inspect") return inspectDevice(data)
      if (setup === "drop") return controller.vault.openDrop(data)
      if (setup === "drop/close") return controller.vault.closeDrop(data)
      if (setup) throw new Failure(405)
      if (!item) return controller.vault.add(data)
      if (action === "rotate") return controller.vault.rotate(item, data)
      if (action === "remove") return controller.vault.remove(item, data)
      if (action === "fields") return controller.vault.setFields(item, data)
      if (action === "login") return controller.vault.setLogin(item, data)
      if (action === "trust") return controller.vault.trust(item, data)
      if (action === "choices") return controller.vault.choices(item, data)
      return controller.vault.test(item, data)
    }
    // The owner's devices for alerts. Only the owner can see or change them.
    const alerts = /^\/v1\/push(?:\/(subscribe|unsubscribe|test))?$/.exec(url)
    if (alerts) {
      if (!isOwner) throw new Failure(403)
      if (req.method === "GET" && !alerts[1]) return push.view()
      if (req.method !== "POST" || !alerts[1]) throw new Failure(405)
      const data = await body(req)
      if (alerts[1] === "subscribe") return push.subscribe(data)
      if (alerts[1] === "unsubscribe") return push.unsubscribe(data)
      fields(data, [])
      return { sent: (await push.send({ title: "Pirlo", body: "Alerts work on this device.", url: "/console/", tag: "test" }, 60))
        .filter(s => s >= 200 && s < 300).length }
    }
    const owned = /^\/v1\/(pairings|rules|rules\/starter|agents|settings\/first-ask|gateways\/([0-9a-f-]{36})\/revoke|agents\/([0-9a-f-]{36})\/remove)$/.exec(url)
    if (owned) {
      if (!isOwner) throw new Failure(403)
      if (!controller.agents) throw new Failure(404)
      if (req.method === "GET" && url === "/v1/agents") return agentsView()
      if (req.method !== "POST") throw new Failure(405)
      const data = await body(req)
      if (owned[1] === "rules") return { rule: controller.setRule(data) }
      if (owned[1] === "rules/starter") return { rules: controller.starterRules(data) }
      if (owned[1] === "settings/first-ask") return controller.agents.setFirstAsk(data)
      fields(data, [])
      if (owned[1] === "pairings") return controller.agents.pairing()
      if (owned[2]) controller.agents.revoke(owned[2])
      else if (owned[3]) controller.agents.removeAgent(owned[3])
      else throw new Failure(405)
      return agentsView()
    }
    if (req.method === "GET" && url === "/v1/activity" && isOwner) return controller.store.history()
    if (req.method === "GET" && url === "/v1/grants" && isOwner)
      return controller.store.all().map(g => controller.status(g.id))
    if (req.method === "POST" && url === "/v1/grants" && !isOwner) {
      const data = await body(req)
      if (worker && (data?.operation !== worker || data?.agent !== worker)) throw new Failure(403)
      return controller.request(data, clientId)
    }
    const match = /^\/v1\/grants\/([0-9a-f-]{36})(?:\/(decision|revoke|release|execute))?$/.exec(url)
    if (!match) throw new Failure(404)
    const [, id, action] = match
    if (!isOwner) controller.assigned(id, clientId)
    if (req.method === "GET" && !action) return controller.status(id)
    if (req.method !== "POST" || !action) throw new Failure(405)
    if (action === "execute") {
      if (!worker) throw new Failure(403)
      return controller.execute(id, clientId, await body(req, EXECUTE_BODY_LIMIT))
    }
    if (isOwner !== (action !== "release")) throw new Failure(403)
    const data = await body(req)
    if (action === "decision") return controller.decide(id, data)
    fields(data, [])
    return controller.close(id, isOwner ? "revoked" : "released")
  }

  function listener(trusted?: OwnerConfig, keyPage = false) {
    return createServer({ requestTimeout: 10_000 }, async (req, res) => {
      res.setHeader("Content-Type", "application/json")
      res.setHeader("Cache-Control", "no-store")
      try {
        if (trusted) verifyOwner(req, trusted)
        if (keyPage) {
          if (!serveDrop(req, res)) res.end(JSON.stringify(await dropRoute(req)))
          return
        }
        if ((!identity || trusted) && serveConsole(req, res, !!trusted)) return
        res.end(JSON.stringify(await route(req, !!trusted)))
      } catch (error) {
        res.statusCode = error instanceof Failure ? error.status : 500
        res.end(JSON.stringify({ error: res.statusCode, ...(error instanceof Failure && error.reason ? { reason: error.reason } : {}) }))
      }
    })
  }

  // Do not listen until recovery has finished, including expired grant cleanup.
  try {
    await controller.recover()
  } catch {
    console.error("Recovery failed. No requests admitted.")
    process.exit(1)
  }
  setInterval(() => controller.tick(), 1000)
  if (identity) listener(identity).listen(identity.socket)
  if (drop) listener(drop, true).listen(drop.socket)
  listener().listen(port, "127.0.0.1", () => console.log("Pirlo lab ready on 127.0.0.1:" + port))
  if (tailnet) listener().listen(port, tailnet, () => console.log("Pirlo worker API also on the tailnet address"))
}
