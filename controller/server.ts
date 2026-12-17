import { createServer, type IncomingMessage } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { catalog, digest, service, type Operation } from "./catalog.ts"
import { Controller, fields } from "./controller.ts"
import { Failure, Store } from "./store.ts"
import { OpenShell } from "./openshell.ts"
import { serveConsole } from "./console.ts"
import { ownerConfig, verifyOwner, type OwnerConfig } from "./owner.ts"

const { PIRLO_OWNER_TOKEN: owner, PIRLO_CLIENT_TOKEN: client, PIRLO_DB: path } = process.env
const identity = ownerConfig(process.env)
const valid = (s?: string) => !!s && /^[a-f0-9]{64}$/.test(s)
if (!path || !client || !valid(client) || owner === client || (!identity && !valid(owner)))
  throw new Error("Set PIRLO_DB, a client token and a separate owner authentication method")

process.umask(0o077)
const controller = new Controller(new Store(path), new OpenShell())
const hash = (s: string) => createHash("sha256").update(s).digest()
const credentials = { owner: owner && hash("Bearer " + owner), client: hash("Bearer " + client) }
const workers = new Map<Operation, Buffer>()
const used = new Set([owner, client])
for (const role of Object.keys(catalog)) {
  const token = process.env["PIRLO_" + role.toUpperCase() + "_TOKEN"]
  if (!token) continue
  if (!/^[a-f0-9]{64}$/.test(token) || used.has(token)) throw new Error("Invalid worker credential")
  used.add(token)
  workers.set(role, hash("Bearer " + token))
}

async function body(req: IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") throw new Failure(415)
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 4096) throw new Failure(413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new Failure(400)
  }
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
  if (req.method === "GET" && url === "/v1/console") {
    if (!isOwner) throw new Failure(403)
    const grants = controller.store.all().map(g => controller.status(g.id))
    return { grants, activity: controller.store.history(), operations: catalog, service: service.title,
      roles: [...workers.keys()], now: Date.now() }
  }
  if (req.method === "GET" && url === "/v1/operations")
    return { service, operations: worker ? { [worker]: catalog[worker] } : catalog }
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
    return controller.execute(id, clientId, await body(req))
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
