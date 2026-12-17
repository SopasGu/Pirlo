import { createServer, type IncomingMessage } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { catalog } from "./catalog.ts"
import { Controller, fields } from "./controller.ts"
import { Failure, Store } from "./store.ts"
import { OpenShell } from "./openshell.ts"

const { PIRLO_OWNER_TOKEN: owner, PIRLO_CLIENT_TOKEN: client, PIRLO_DB: path } = process.env
if (!path || !owner || !client || owner === client || ![owner, client].every(s => /^[a-f0-9]{64}$/.test(s)))
  throw new Error("Set PIRLO_DB and distinct random 32-byte hex owner and client tokens")

process.umask(0o077)
const controller = new Controller(new Store(path), new OpenShell())
const hash = (s: string) => createHash("sha256").update(s).digest()
const credentials = { owner: hash("Bearer " + owner), client: hash("Bearer " + client) }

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

async function route(req: IncomingMessage) {
  const auth = hash(req.headers.authorization ?? "")
  const isOwner = timingSafeEqual(auth, credentials.owner)
  if (!isOwner && !timingSafeEqual(auth, credentials.client)) throw new Failure(401)
  const url = req.url ?? ""
  if (req.method === "GET" && url === "/v1/operations") return catalog
  if (req.method === "GET" && url === "/v1/activity" && isOwner) return controller.store.history()
  if (req.method === "GET" && url === "/v1/grants" && isOwner)
    return controller.store.all().map(g => controller.status(g.id))
  if (req.method === "POST" && url === "/v1/grants" && !isOwner)
    return controller.request(await body(req))
  const match = /^\/v1\/grants\/([0-9a-f-]{36})(?:\/(decision|revoke|release))?$/.exec(url)
  if (!match) throw new Failure(404)
  const [, id, action] = match
  if (req.method === "GET" && !action) return controller.status(id)
  if (req.method !== "POST" || !action) throw new Failure(405)
  if (isOwner !== (action !== "release")) throw new Failure(403)
  const data = await body(req)
  if (action === "decision") return controller.decide(id, data)
  fields(data, [])
  return controller.close(id, isOwner ? "revoked" : "released")
}

const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
  res.setHeader("Content-Type", "application/json")
  res.setHeader("Cache-Control", "no-store")
  try {
    res.end(JSON.stringify(await route(req)))
  } catch (error) {
    res.statusCode = error instanceof Failure ? error.status : 500
    res.end(JSON.stringify({ error: res.statusCode }))
  }
})

// Do not listen until recovery has finished, including expired grant cleanup.
try {
  await controller.recover()
} catch {
  console.error("Recovery failed. No requests admitted.")
  process.exit(1)
}
setInterval(() => controller.tick(), 1000)
server.listen(18767, "127.0.0.1", () => console.log("Pirlo lab ready on 127.0.0.1:18767"))
