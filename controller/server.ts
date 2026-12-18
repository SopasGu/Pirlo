import { createServer, type IncomingMessage } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { digest, services, type Binding, type Operation } from "./catalog.ts"
import { Controller, fields } from "./controller.ts"
import { Failure, Store } from "./store.ts"
import { OpenShell } from "./openshell.ts"
import { serveConsole } from "./console.ts"
import { ownerConfig, verifyOwner, type OwnerConfig } from "./owner.ts"
import { tailnetAddress } from "./listen.ts"
import { EXECUTE_BODY_LIMIT, readJson as body } from "./http.ts"

const { PIRLO_OWNER_TOKEN: owner, PIRLO_CLIENT_TOKEN: client, PIRLO_DB: path } = process.env
const identity = ownerConfig(process.env)
const tailnet = tailnetAddress(process.env)
const valid = (s?: string) => !!s && /^[a-f0-9]{64}$/.test(s)
if (!path || !client || !valid(client) || owner === client || (!identity && !valid(owner)))
  throw new Error("Set PIRLO_DB, a client token and a separate owner authentication method")

process.umask(0o077)
const controller = new Controller(new Store(path), new OpenShell())
const hash = (s: string) => createHash("sha256").update(s).digest()
const credentials = { owner: owner && hash("Bearer " + owner), client: hash("Bearer " + client) }
const workers = new Map<Operation, Buffer>()
const used = new Set([owner, client])
// Legacy lab workers: one static token per operation of the single service.
for (const role of services.length === 1 ? Object.keys(services[0].operations) : []) {
  const token = process.env["PIRLO_" + role.toUpperCase() + "_TOKEN"]
  if (!token) continue
  if (!/^[a-f0-9]{64}$/.test(token) || used.has(token)) throw new Error("Invalid worker credential")
  used.add(token)
  workers.set(role, hash("Bearer " + token))
}

async function route(req: IncomingMessage, verified: boolean) {
  const auth = hash(req.headers.authorization ?? "")
  const isOwner = verified || (!!credentials.owner && timingSafeEqual(auth, credentials.owner))
  const worker = [...workers].find(([, key]) => timingSafeEqual(auth, key))?.[0]
  if (!worker && !isOwner && !timingSafeEqual(auth, credentials.client)) throw new Failure(401)
  const session = req.headers["x-pirlo-session"]
  if (worker && (typeof session !== "string" || !/^[a-f0-9]{64}$/.test(session))) throw new Failure(401)
  const clientId = worker ? "openclaw/" + worker + "/" + digest(session) : "lab"
  const url = req.url ?? ""
  // The legacy single-service view: its one resource, when there is exactly one.
  const primary = services.length === 1 ? services[0] : undefined
  let binding: Binding | undefined
  try {
    binding = controller.binding(controller.defaultResource())
  } catch {}
  const operations = primary?.catalogFor(binding) ?? {}
  if (req.method === "GET" && url === "/v1/console") {
    if (!isOwner) throw new Failure(403)
    const grants = controller.store.all().map(g => controller.status(g.id))
    return { grants, activity: controller.store.history(), operations, service: primary?.title ?? "Pirlo",
      services: services.map(s => ({ id: s.id, title: s.title, vault: !!s.spec.vault, operations: s.operations })),
      roles: [...workers.keys()], vault: controller.vault?.view() ?? null, now: Date.now() }
  }
  if (req.method === "GET" && url === "/v1/operations") {
    if (!primary) throw new Failure(404)
    return { service: primary.info(binding), operations: worker ? { [worker]: operations[worker] } : operations }
  }
  const vault = /^\/v1\/vault(?:\/([0-9a-f-]{36})\/(rotate|test|remove))?$/.exec(url)
  if (vault) {
    if (!isOwner) throw new Failure(403)
    if (!controller.vault) throw new Failure(404)
    const [, item, action] = vault
    if (req.method === "GET" && !item) return controller.vault.view()
    if (req.method !== "POST") throw new Failure(405)
    const data = await body(req)
    if (!item) return controller.vault.add(data)
    if (action === "rotate") return controller.vault.rotate(item, data)
    if (action === "remove") return controller.vault.remove(item, data)
    return controller.vault.test(item, data)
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

function listener(trusted?: OwnerConfig) {
  return createServer({ requestTimeout: 10_000 }, async (req, res) => {
    res.setHeader("Content-Type", "application/json")
    res.setHeader("Cache-Control", "no-store")
    try {
      if (trusted) verifyOwner(req, trusted)
      if ((!identity || trusted) && serveConsole(req, res, !!trusted)) return
      res.end(JSON.stringify(await route(req, !!trusted)))
    } catch (error) {
      res.statusCode = error instanceof Failure ? error.status : 500
      res.end(JSON.stringify({ error: res.statusCode }))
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
listener().listen(18767, "127.0.0.1", () => console.log("Pirlo lab ready on 127.0.0.1:18767"))
if (tailnet) listener().listen(18767, tailnet, () => console.log("Pirlo worker API also on the tailnet address"))
